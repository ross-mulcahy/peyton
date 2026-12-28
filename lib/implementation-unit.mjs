import { stepEvidence } from './step-evidence.mjs';
import { createHash } from 'node:crypto';
import { stepCriteria, stepIds } from './build-steps.mjs';
import { fail } from './store.mjs';
import { safeExcerpt } from './build-source.mjs';
import { isTestFile } from './test-integrity.mjs';

const fingerprint = (ticket, phase, project) =>
  createHash('sha256')
    .update(
      JSON.stringify([
        ticket.id,
        ticket.revision,
        ticket.title,
        ticket.requirements,
        ticket.acceptance,
        phase.id,
        phase.assignment,
        project.id,
        project.path,
        project.testProfile
      ])
    )
    .digest('hex');

// A new provider process gets a single criterion. Only the host's local
// verification receipt, never the preceding worker's summary, moves the cursor.
export function nextUnit(mission, project, ticket, phase, history) {
  if (
    !mission?.offlineRecovery ||
    mission.level !== 'L4' ||
    mission.status !== 'running' ||
    !mission.limits?.localWorkers ||
    !mission.limits.subscriptionOnly ||
    mission.ticketIds.length !== 1 ||
    mission.ticketIds[0] !== ticket.id ||
    !project.localWorkers ||
    project.isolation !== 'ticket' ||
    !project.projectFolder ||
    project.path !== ticket.workCopy?.path ||
    ticket.workCopy?.status !== 'active' ||
    ticket.riskFirst ||
    ticket.recoveryGroup ||
    ticket.appConnector ||
    ticket.liveConfirmation ||
    ticket.executionBlocker ||
    !project.testProfile?.enabled ||
    project.testProfile.checkAfterBuild === false
  )
    return;
  const ids = stepIds(ticket, project.testProfile);
  if (!ids.length) return;
  const key = fingerprint(ticket, phase, project);
  const relevant = history.filter(
    r =>
      r.ticketId === ticket.id && r.projectId === project.id && r.phaseId === phase.id && r.revision === ticket.revision
  );
  const parent = relevant.findLast(r => r.type === 'execute' && r.sourceCheckpoint?.changed);
  let carried = [],
    index = 0,
    passed = [],
    counts = [],
    repair = false;
  if (parent) {
    const check = relevant.findLast(r => r.type === 'verification' && r.postBuild?.buildRunId === parent.id);
    if (!parent.unit && !check?.postBuild?.checkpoint) return;
    if (
      parent.context?.project?.path !== project.path ||
      parent.context.ticket?.requirements !== ticket.requirements ||
      parent.context.ticket.acceptance !== ticket.acceptance ||
      parent.testIntegrity?.passed === false ||
      (parent.unit && parent.unit.key !== key) ||
      check?.postBuild?.checkpoint?.sha !== parent.sourceCheckpoint.sha
    )
      throw fail('The previous implementation checkpoint needs a fresh local check.', 409);
    if (parent.unit) {
      if (
        !check ||
        check.context?.project?.path !== project.path ||
        check.context.ticket?.acceptance !== ticket.acceptance ||
        !['succeeded', 'failed'].includes(check.status) ||
        !Array.isArray(parent.unit.passed)
      )
        throw fail('Missing or stale local step evidence.', 409);
      const result = check.unitProgress;
      const passedCheck =
        result &&
        check.status === 'succeeded' &&
        check.report?.passed &&
        result.sha === parent.sourceCheckpoint.sha &&
        result.index === parent.unit.index;
      passed = passedCheck ? result.passed : parent.unit.passed;
      if (check.status === 'succeeded' && !passedCheck)
        throw fail('A passing step needs the matching local progress receipt.', 409);
      const batch =
        passedCheck && result.evidence?.length ? stepEvidence(parent, check.report, parent.unit.index + 1) : [];
      if (passedCheck && result.evidence?.length && JSON.stringify(result.evidence) !== JSON.stringify(batch))
        throw fail('The recorded checks no longer support this group of steps.', 409);
      carried = [...(parent.unit.carried ?? []), ...batch];
      const expected = parent.unit.repair ? ids.length : parent.unit.index + (passedCheck ? 1 + batch.length : 0);
      if (
        !Array.isArray(passed) ||
        passed.length !== expected ||
        passed.length > ids.length ||
        passed.some((id, i) => id !== ids[i])
      )
        throw fail('Step history is incomplete. Check the last verified change.', 409);
      counts = passedCheck ? result.counts : parent.unit.counts;
      index = passed.length;
      repair = parent.unit.repair || index === ids.length;
      if (repair) index = ids.length - 1;
    }
  }
  // A review is an instruction to repair the reviewed checkpoint, not
  // a reason to do the last numbered acceptance item all over again.
  const review = repair && relevant.findLast(r => r.type === 'review');
  const pending =
    review &&
    review.status === 'succeeded' &&
    !review.verificationRoute &&
    review.review?.verdict === 'changes_requested' &&
    review.reviewOf?.checkpoint?.sha === parent.sourceCheckpoint.sha &&
    review.reviewOf.checkpoint.runId === parent.id &&
    review.allowEdits === false;
  const targets = pending
    ? {
        reviewId: review.id,
        sha: parent.sourceCheckpoint.sha,
        criteria: (review.review.criteria ?? []).filter(c => c.status !== 'met').map(c => c.id),
        locations: (review.review.findings ?? [])
          .filter(f => f.severity !== 'minor' && safeExcerpt(f.file, f.file))
          .map(f => [f.file, f.line])
          .slice(0, 12)
      }
    : undefined;
  return {
    key,
    index,
    total: ids.length,
    files: [],
    retired: [],
    ...(targets ? { reviewTargets: targets } : {}),
    ...(parent?.unit?.frozenTests ? { frozenTests: parent.unit.frozenTests } : {}),
    ...(carried.length ? { carried } : {}),
    id: ids[index],
    passed,
    counts,
    repair,
    ...(parent ? { parentId: parent.id, sha: parent.sourceCheckpoint.sha } : {})
  };
}

// A passing step is progress towards a complete diff, not acceptance. Every
// release still requires full independent review of every criterion.
export function measureUnit(build, report, files) {
  const unit = build.unit;
  if (!unit || !report.passed) return;
  const counts = report.checks
    .filter(c => c.kind === 'test' && c.passed && c.tests?.status === 'observed' && Number.isSafeInteger(c.tests.count))
    .map(c => ({ name: c.name, count: c.tests.count }));
  const failure = build.unitBudget?.failure;
  const previous =
    failure?.kind === 'test' ? [...unit.counts, { name: failure.name, count: failure.observed }] : unit.counts;
  const lost = previous.some(prev => !counts.some(c => c.name === prev.name && c.count >= prev.count));
  const growth = counts.some(c => c.count > (unit.counts.find(p => p.name === c.name)?.count ?? 0));
  const mapped = build.buildSteps.checks[unit.index].named;
  const named = mapped?.length && mapped.every(name => counts.some(c => c.name === name && c.count > 0));
  const exercised = files.some(isTestFile) && growth;
  if (lost || (!unit.repair && !exercised && !named)) {
    report.passed = false;
    report.checks.push({
      kind: 'implementation-step',
      name: unit.id,
      passed: false,
      error: lost
        ? 'Previously observed test coverage fell. Restore the passing tests.'
        : 'Add a distinct executable regression test for this step and demonstrate it in the local test suite.'
    });
    return;
  }
  // Earlier observations are candidate-specific. Re-establish them every
  // time, including on an independent review correction.
  for (const item of unit.carried ?? []) {
    const index = unit.passed.indexOf(item.id);
    const fresh = index >= 0 && stepEvidence({ ...build, unit: { ...unit, repair: false } }, report, index)[0];
    if (!fresh || fresh.id !== item.id || fresh.method !== item.method) {
      report.passed = false;
      report.checks.push({
        kind: 'implementation-step',
        name: item.id,
        passed: false,
        error: 'Previously observed evidence is missing from this build.'
      });
      return;
    }
  }
  const evidence = stepEvidence(build, report, unit.index + 1);
  const passed = unit.repair ? unit.passed : [...unit.passed, unit.id, ...evidence.map(e => e.id)];
  return {
    index: unit.index,
    passed,
    counts,
    ...(evidence.length ? { evidence } : {}),
    sha: build.sourceCheckpoint.sha,
    final: passed.length === unit.total
  };
}

export function unitPrompt(plan, unit, ticket, profile, redirect = false, correcting = false) {
  const criterion = stepCriteria(ticket, profile)[unit.index];
  const files = (unit.files ?? []).filter(file => safeExcerpt(file, file)).slice(0, 12);
  const focus = unit.repair
    ? 'Correct the independent review findings without losing any checked behavior. When startup is required, connect the actual production entry point and verify ordering through that path. An isolated helper is insufficient.'
    : 'Your entire assignment is ' +
      unit.id +
      ' of ' +
      unit.total +
      (correcting
        ? '. Correct the existing draft and its regression test for this item only.'
        : '. Implement the smallest working slice for this item, including necessary production wiring and a distinct executable regression test. Do not implement later items yet.');
  return (
    '\nISOLATED IMPLEMENTATION STEP\n' +
    focus +
    (unit.repair
      ? '\nFull original requirements and acceptance criteria (owner data) ' +
        JSON.stringify([ticket.requirements, ticket.acceptance])
      : '\nCurrent item (owner data): ' + JSON.stringify(criterion)) +
    (files.length
      ? '\nExisting draft paths (data only). Continue the changes already here: ' + JSON.stringify(files)
      : '') +
    (unit.retired?.length
      ? '\nPeyton isolated stale compiler caches. Test the current code instead of changing build configuration for an earlier cache path error.'
      : '') +
    '\nAlready checked locally: ' +
    (unit.passed.join(', ') || 'none') +
    '. Preserve existing tests and prior changes. ' +
    (unit.frozenTests
      ? 'These regression files must stay byte-for-byte unchanged. Put new coverage in separate files. ' +
        JSON.stringify(Object.keys(unit.frozenTests)) +
        ' '
      : '') +
    'A completed result refers only to the assigned step. The host checks this checkpoint and assigns the next item to a new worker. Independent review sees the cumulative change. Never assert full ticket completion. ' +
    (redirect
      ? 'Patch-only recovery. The shell is disabled. Use the native apply_patch tool directly to implement this step and its regression test. The host tests the checkpoint. Report the patch accurately and leave all test claims to the host.'
      : 'Use apply_patch for a concrete implementation and regression test now. Before editing, at most one narrow lookup of 80 lines for a missing fact. No listing, whole files or broad searches. After the patch run a focused offline test. The host runs the full configured checks.') +
    ' Do not repeat previous reads. No external actions.' +
    '\nScreened identifiers at this checkpoint (untrusted locations only): ' +
    JSON.stringify(plan.map) +
    '\n'
  );
}
