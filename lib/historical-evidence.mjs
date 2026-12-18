import { dispatchBlockers, verificationStamp, changedFiles } from './autonomy.mjs';
import { digest } from './blocker-plan.mjs';
import { checkpointChange } from './checkpoint-review.mjs';
import { checkPair, comparisonView } from './build-comparison.mjs';
import { blockingFindings } from './code-review.mjs';
import { completionRecord } from './completion.mjs';
import { ticketBudgetReason } from './mission-budget.mjs';
import { sameCheck } from './native-evidence.mjs';
import { planUnchanged } from './queue.mjs';
import { fail, now } from './store.mjs';
import { ticketView } from './ticket-folder.mjs';
import { reviewUnresolved } from './ticket-state.mjs';
import { currentVerification, verificationPhase } from './verification.mjs';
import { dependencyImpact } from './evidence-reconciliation.mjs';

const changed = () => fail('The checked files, review or saved evidence changed. Keep verification on hold.', 409);
const exact = (run, view, t) =>
  Array.isArray(run?.report?.checks) &&
  sameCheck(run, view, t) &&
  run.provider === 'local' &&
  run.context.ticket?.requirements === t.requirements &&
  run.context.ticket?.acceptance === t.acceptance &&
  run.report.checks.length > 0 &&
  run.report.checks.every(c => c.passed === true) &&
  !!run.report.source?.sha256 &&
  !!run.report.targets?.sha256;

// Historical evidence can explain a final owner follow-up. It cannot change
// the review verdict or establish that a live action ran on a newer build.
function historyFor(store, p, t, runs, check) {
  const prior = t.recoveryReceipt,
    phase = t.phases.at(-1);
  if (
    !prior?.missionId ||
    !prior.summary ||
    prior.revision !== t.revision ||
    prior.phaseId !== phase.id ||
    prior.previousBlocker?.phaseId !== phase.id ||
    prior.previousBlocker.revision !== t.revision
  )
    return;
  const settings = store.all('local_settings');
  const record = settings.find(a => a.id === 'recovery-evidence:' + prior.missionId);
  const receipt = record?.receipt;
  const earlier = runs.find(a => a.id === prior.runId);
  const blocker = runs.find(a => a.id === prior.previousBlocker.runId);
  if (
    record?.ticketId !== t.id ||
    record.projectId !== p.id ||
    receipt?.passed !== true ||
    receipt.resolved !== true ||
    receipt.phaseCompleted !== true ||
    receipt.outstanding?.length !== 0 ||
    receipt.summary !== prior.summary ||
    receipt.ticketId !== t.id ||
    receipt.missionId !== prior.missionId ||
    receipt.sourceRunId !== blocker?.id ||
    !blocker ||
    blocker.projectId !== p.id ||
    blocker.type !== 'execute' ||
    blocker.status !== 'succeeded' ||
    blocker.phaseId !== phase.id ||
    blocker.result?.outcome !== 'blocked' ||
    !earlier ||
    !exact(earlier, ticketView(p, t), t) ||
    earlier.report.source.sha256 !== check.report.source.sha256 ||
    !(
      Date.parse(earlier.endedAt) <= Date.parse(blocker.endedAt) &&
      Date.parse(blocker.endedAt) <= Date.parse(receipt.completedAt) &&
      Date.parse(receipt.completedAt) < Date.parse(check.startedAt)
    )
  )
    return;
  const comparison = settings.find(a => a.id === 'comparison:' + t.id);
  if (
    comparison &&
    (comparison.runId !== earlier.id ||
      !Array.isArray(comparison.builds) ||
      comparison.builds.length !== 2 ||
      !comparison.builds.every(b => b?.label && /^\d+$/.test(b.build)))
  )
    return;
  const view = comparison && comparisonView(settings, p, t);
  let observation;
  if (comparison) {
    if (
      !view?.observation ||
      !view.observation.results.every(r => /^(?:worked|passed|success)[.!]?$/i.test(r.trim())) ||
      !comparison.builds.every(
        b => b.identifier && /^[a-f0-9]{64}$/.test(b.sha256) && /^[a-f0-9]{40,64}$/.test(b.cdhash)
      )
    )
      return;
    try {
      checkPair(comparison.builds, Number(comparison.builds[0].build));
    } catch {
      return;
    }
    observation = { noteId: view.observation.noteId, builds: view.builds.map(b => b.build), at: view.observation.at };
  }
  return {
    key: digest([record, comparison, earlier.report, blocker.id, observation]),
    runId: earlier.id,
    missionId: prior.missionId,
    observation
  };
}

// Only a redundant verification worker which exhausted its allowance without
// touching the reviewed checkpoint can leave this kind of obsolete hold.
export function historicalPlan(store, p, t, job) {
  const phase = t.phases.at(-1);
  if (
    p.autonomy !== 'L4' ||
    !p.integration ||
    p.isolation !== 'ticket' ||
    p.testProfile?.browser?.url ||
    p.folderAccess?.mode !== 'read-write' ||
    p.folderAccess.path !== p.path ||
    job?.status !== 'paused' ||
    job.pauseRequested ||
    job.mode !== 'continue' ||
    job.accessMode !== 'inherit' ||
    job.appConnectorOnly ||
    job.projectId !== p.id ||
    job.ticketId !== t.id ||
    job.approval ||
    t.projectId !== p.id ||
    t.deletedAt ||
    t.status !== 'ready' ||
    t.condition !== 'cancelled' ||
    t.workCopy?.status !== 'active' ||
    t.workCopy.folder !== p.path ||
    t.liveConfirmation ||
    t.appConnector ||
    t.executionBlocker ||
    t.loopGuard ||
    t.recoveryGroup ||
    t.qaDefect ||
    t.questions.some(q => !q.answer) ||
    reviewUnresolved(t) ||
    !phase ||
    phase.status !== 'pending' ||
    phase.checksPending ||
    phase.reviewPending ||
    !verificationPhase(p, phase, t) ||
    (phase.assignment?.provider ?? t.provider) === 'manual' ||
    t.phases.slice(0, -1).some(a => a.status !== 'completed') ||
    !planUnchanged(job, t, p) ||
    dispatchBlockers(t, store.where('tickets', 'projectId', p.id), p).length
  )
    return;
  const manual = job.manualPause === true;
  if (manual ? job.waitingOn !== 'owner' : !job.budgetHeld || job.waitingOn !== 'external' || job.autopilotPaused)
    return;
  const runs = store.where('runs', 'ticketId', t.id).filter(r => r.revision === t.revision);
  const [build, check, review, last] = runs.slice(-4);
  if (
    !build ||
    [build, check, review, last].some(
      r => r.projectId !== p.id || r.queueId !== job.id || !job.runIds?.includes(r.id)
    ) ||
    job.activeRunId !== last.id ||
    last.type !== 'execute' ||
    last.status !== 'cancelled' ||
    last.phaseId !== phase.id ||
    !last.error?.startsWith(ticketBudgetReason) ||
    !last.tokenAllowance ||
    last.failureKind ||
    last.testIntegrity?.passed === false ||
    last.activityLedger?.files?.length !== 0 ||
    changedFiles(last) ||
    last.sourceCheckpoint?.changed !== false ||
    last.context?.project?.path !== t.workCopy.path ||
    build.type !== 'execute' ||
    build.sourceCheckpoint?.changed !== true ||
    build.claimCheck?.passed === false ||
    build.sourceCheckpoint.branch !== 'peyton/PT-' + t.id ||
    last.sourceCheckpoint.branch !== build.sourceCheckpoint.branch ||
    last.sourceCheckpoint.sha !== build.sourceCheckpoint.sha ||
    check.phaseId !== build.phaseId ||
    review.phaseId !== build.phaseId ||
    !t.phases.some(a => a.id === build.phaseId && a.status === 'completed') ||
    !exact(check, ticketView(p, t), t) ||
    !check.report.checks.some(c => c.kind === 'test' && c.tests?.status === 'observed' && c.tests.count > 0) ||
    review.type !== 'review' ||
    review.reviewOf?.truncated !== false ||
    !review.reviewOf.checkpoint ||
    !Array.isArray(review.reviewOf.buildRunIds) ||
    review.reviewOf.checkpoint.phaseId !== build.phaseId ||
    digest(check.postBuild?.checkpoint ?? null) !== digest(review.reviewOf.checkpoint) ||
    !Array.isArray(review.review?.findings) ||
    blockingFindings(review.review).length ||
    review.review.findings.some(f => f.severity === 'blocker')
  )
    return;
  const stamp = verificationStamp(t, runs);
  if (
    !stamp?.checkpoint ||
    stamp.buildRunId !== build.id ||
    stamp.reviewRunId !== review.id ||
    stamp.checksRunId !== check.id
  )
    return;
  const history = historyFor(store, p, t, runs, check);
  if (t.recoveryReceipt && !history) return;
  const lines = (t.acceptance ?? '')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);
  const criteria = review.review.criteria;
  if (!lines.length || !Array.isArray(criteria) || criteria.length !== lines.length) return;
  let followUp;
  for (const [i, line] of lines.entries()) {
    const criterion = criteria[i];
    if (criterion?.id !== 'AC' + (i + 1) || !criterion.evidence?.trim()) return;
    const rule = p.testProfile.acceptanceChecks?.find(r => r.criterion === line);
    if (
      rule?.checks.some(
        name => !check.report.checks.some(c => c.kind === 'test' && c.name === name && c.tests?.status === 'observed')
      )
    )
      return;
    if (criterion.status === 'met') continue;
    if (
      criterion.status !== 'unclear' ||
      !history?.observation ||
      i !== lines.length - 1 ||
      !/\bbuilds?\b/i.test(line) ||
      !/\bbefore final acceptance\b/i.test(line)
    )
      return;
    followUp = criterion.id;
  }
  return {
    kind: 'historical',
    ticketId: t.id,
    manual,
    stamp,
    history,
    followUp,
    key: digest([
      t,
      p.updatedAt,
      job.id,
      job.updatedAt,
      build.sourceCheckpoint,
      check.report,
      review.reviewOf,
      review.review,
      last.id,
      last.sourceCheckpoint,
      history
    ])
  };
}

export async function reconcileHistory(app, p, plan, current, finish) {
  const { store } = app,
    t = store.get('tickets', plan.ticketId),
    phase = t.phases.at(-1),
    view = ticketView(p, t);
  const runs = store.where('runs', 'ticketId', t.id);
  const review = runs.find(a => a.id === plan.stamp.reviewRunId);
  current();
  const change = await checkpointChange(app, t, review.reviewOf.checkpoint);
  // Earlier non-incremental reviews listed the entire phase's successful
  // workers followed by the stopped edit. Reconstruct that exact legacy list.
  const legacy = runs
    .filter(
      r =>
        r.type === 'execute' &&
        r.projectId === p.id &&
        r.revision === t.revision &&
        r.phaseId === review.phaseId &&
        (r.status === 'succeeded' || r.id === plan.stamp.buildRunId)
    )
    .map(r => r.id);
  const recorded = review.reviewOf.buildRunIds;
  if (
    (digest(change.buildRunIds) !== digest(recorded) &&
      !(
        change.buildRunIds.length === 1 &&
        legacy.at(-1) === plan.stamp.buildRunId &&
        digest(recorded) === digest(legacy)
      )) ||
    digest(change.files) !== digest(review.reviewOf.files ?? null)
  )
    throw changed();
  await app.sourceControl.assertReviewed(p, [{ ...t, verified: plan.stamp }]);
  const check = await currentVerification(view, t, phase, runs);
  if (check?.id !== plan.stamp.checksRunId) throw changed();
  const record = completionRecord(t, view, runs, check);
  if (
    record.gaps.some(a => !['reconcile earlier evidence with this build', 'remaining acceptance evidence'].includes(a))
  )
    throw changed();
  const build = check.report.checks.find(c => c.kind === 'native-smoke')?.nativeBuild;
  const observation = plan.history?.observation;
  const message =
    (build ? 'Build ' + build : 'The reviewed copy') +
    ' passed local checks. Peyton verified the saved Git checkpoint and independent code review.' +
    (observation ? ' Your results for Builds ' + observation.builds.join(' and ') + ' are historical.' : '') +
    (plan.followUp ? ' Review ' + plan.followUp + ' before final acceptance.' : ' Ready for your review.');
  store.atomic(() => {
    current();
    const at = now();
    const completion = {
      ...record,
      criteria: record.criteria.map(a => (a.id === plan.followUp ? { ...a, state: 'unverified', evidence: null } : a)),
      gaps: plan.followUp ? ['owner acceptance'] : [],
      next: plan.followUp ? 'Review ' + plan.followUp + ' before acceptance.' : 'ready for review',
      reconciliation: {
        at,
        build,
        history: plan.history,
        followUp: plan.followUp,
        manualResume: plan.manual,
        checkpoint: plan.stamp.checkpoint
      }
    };
    const next = {
      ...t,
      condition: '',
      status: 'review',
      updatedAt: at,
      completion,
      verified: { ...plan.stamp, at },
      phases: t.phases.map(a =>
        a.id === phase.id ? { ...a, status: 'completed', evidence: message, runId: check.id } : a
      )
    };
    const impact = dependencyImpact(store, p, t, next);
    store.put('tickets', next);
    finish({ message, ticketIds: [t.id] }, impact);
  });
}
