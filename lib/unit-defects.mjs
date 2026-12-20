import { contractConflict } from './contract-recovery.mjs';
import { assertionRecovery, assertionSite, regressionCandidate, supportsReplay } from './assertion-recovery.mjs';
import { isTestFile } from './test-integrity.mjs';

// A read-only diagnosis may finish after verification. Never look through a
// running worker, another edit or another check to find an older failure.
export function stepHistory(history) {
  const guidance = (run, check) =>
    run?.type === 'guidance' &&
    run.allowEdits === false &&
    run.fileAccess?.mode === 'read-only' &&
    ['succeeded', 'failed', 'cancelled'].includes(run.status) &&
    check?.type === 'verification' &&
    check.revision === run.revision &&
    check.projectId === run.projectId &&
    check.ticketId === run.ticketId;
  const steps = guidance(history.at(-1), history.at(-2)) ? history.slice(0, -1) : history;
  const check = steps.at(-1);
  // A budget yield can start read-only guidance before its queued check.
  // Bridge only an exact build -> guidance -> check chain, preserving all usage.
  if (
    guidance(steps.at(-2), check) &&
    steps.at(-3)?.type === 'execute' &&
    check.postBuild?.buildRunId === steps.at(-3).id &&
    steps.at(-2).missionId === check.missionId
  )
    return [...steps.slice(0, -2), check];
  return steps;
}

function identifiers(detail, count) {
  if (!Array.isArray(detail?.tests) || detail.tests.length !== count) return [];
  const names = new Set(
    detail.tests.filter(
      s => typeof s === 'string' && /^[\w.:-]{1,120}$/.test(s) && !/token|secret|password|[a-z0-9]{32}/i.test(s)
    )
  );
  return names.size === count ? [...names].sort() : [];
}

// Recover identifiers missing from older receipts only via their exact
// verification and parent. A change of error text or line is not progress.
function priorNames(history, build, prior) {
  if (prior.tests) return identifiers(prior, prior.count);
  const proof = history.find(r => r.id === build.unitBudget.checkId);
  if (
    !proof ||
    proof.type !== 'verification' ||
    proof.status !== 'failed' ||
    proof.ticketId !== build.ticketId ||
    proof.projectId !== build.projectId ||
    proof.revision !== build.revision ||
    proof.phaseId !== build.phaseId ||
    !build.unit.parentId ||
    proof.postBuild?.buildRunId !== build.unit.parentId ||
    proof.postBuild?.checkpoint?.sha !== build.unit.sha
  )
    return [];
  const check = proof.report?.checks?.find(c => !c.passed && c.name === prior.name && c.kind === prior.kind);
  return check?.tests?.count === prior.observed ? identifiers(check.failure, prior.count) : [];
}

export function defectEvidence(history, build, check, failed, count) {
  const detail = failed.failure;
  const prior = build.unitBudget?.failure;
  const names = identifiers(detail, count);
  const observed = failed.tests?.count ?? 0;
  if (detail.total != null && detail.total !== observed) return;
  const lastFile = detail.locations?.at(-1)?.split(':')[0];
  const target =
    failed.kind === 'build'
      ? 'compiler'
      : lastFile &&
          isTestFile(lastFile) &&
          /^(TypeError|KeyError|IndexError|AttributeError|ReferenceError)$/.test(detail.exception)
        ? 'test-contract'
        : 'implementation';
  const base = { kind: failed.kind, name: failed.name, count, observed, tests: names, target };
  const site = names.length === 1 && assertionSite(failed, names[0]);
  if (site) Object.assign(base, { site });
  const source = check.report?.productionSource;
  const profile = build.context?.project?.testProfile;
  if (
    !prior &&
    site &&
    source &&
    profile?.sources?.includes(source) &&
    supportsReplay(profile, base) &&
    build.unit?.sha &&
    history.some(
      r =>
        r.type === 'verification' &&
        r.status === 'succeeded' &&
        r.report?.passed &&
        r.postBuild?.buildRunId === build.unit.parentId &&
        r.postBuild?.checkpoint?.sha === build.unit.sha &&
        r.ticketId === build.ticketId &&
        r.revision === build.revision &&
        r.projectId === build.projectId &&
        r.report?.checks?.some(
          c => c.kind === 'test' && c.name === base.name && c.passed && c.tests?.count === observed
        )
    )
  ) {
    return {
      ...base,
      production: { source, file: site.file, lines: [site.line], assertions: 1, priorSha: build.unit.sha }
    };
  }
  if (!prior) return base;
  if (
    prior.kind === 'build' &&
    failed.kind === 'test' &&
    check.report.checks.some(c => c.kind === 'build' && c.name === prior.name && c.passed)
  )
    return base;
  if (
    failed.kind === 'test' &&
    prior.kind === 'test' &&
    prior.name === failed.name &&
    prior.observed === observed &&
    !(prior.cleared ?? []).includes(detail.tests?.[0])
  ) {
    const production = regressionCandidate(history, build, failed, count);
    if (production) return { ...base, count: 1, tests: [detail.tests[0]], production, cleared: prior.cleared ?? [] };
  }
  if (prior.production) {
    const conflict = contractConflict(history, build, check, base, detail);
    if (conflict) return { ...base, conflict, cleared: [...(prior.cleared ?? []), ...prior.tests] };
    return;
  }
  if (prior.kind !== failed.kind || prior.name !== failed.name || observed < prior.observed || count > prior.count)
    return;
  if (failed.kind === 'build') return count < prior.count ? base : undefined;
  const before = priorNames(history, build, prior);
  const retired = prior.cleared ?? [];
  if (names.some(id => retired.includes(id))) return;
  if (count === 1 && prior.count === 1 && site && before.length === 1 && before[0] === names[0]) {
    const assertion = assertionRecovery(history, build, failed, names[0]);
    if (!assertion) return;
    return { ...base, assertion, cleared: retired };
  }
  const cleared = before.filter(id => !names.includes(id));
  // One failure replacing another is a lead for a bounded investigation.
  // Never count a replacement as verified or fund a cycle back to an old ID.
  if (
    count === prior.count &&
    (!names.length ||
      !cleared.length ||
      detail.total !== observed ||
      !Number.isSafeInteger(detail.failures) ||
      !Number.isSafeInteger(detail.errors))
  )
    return;
  return {
    ...base,
    cleared: [...new Set([...retired, ...(names.length ? cleared : [])])],
    introduced: names.filter(id => !before.includes(id)),
    replacement: count === prior.count
  };
}

export function correctionPrompt(budget) {
  const failure = budget?.failure;
  if (!failure) return '';
  if (failure.production)
    return '\nPRODUCTION REPAIR ONLY. Use the native apply_patch tool directly in the current disposable directory. Shell is disabled. Change one traced implementation file. All tests are frozen. The host rejects test edits, extra files and empty patches. This supersedes general instructions to add or edit a test. Preserve normal inputs and legitimate behaviour. Do not hard-code fixture values or branch on tests. Return a completed patch for host verification without claiming tests ran.\n';
  const focus =
    failure.target === 'test-contract'
      ? 'A runtime error surfaced inside a test. First trace the exact failing expression. Compare return types and call options in the implementation, documented contract and other callers. Check for a variable holding a different representation than the assertion expects.'
      : failure.target === 'compiler'
        ? 'Fix the specific compiler diagnostic first.'
        : 'Compare the failing assertion with the specified behavior and the implementation. Investigate production behavior first.';
  return (
    '\nCORRECTION OF THE CURRENT STEP\n' +
    focus +
    ' Treat this as a hypothesis. If a draft test misuses a proven contract, fix that test directly and retain or strengthen its behavior assertions. A test-only correction is sufficient when production behavior is correct. Otherwise fix the implementation. Never change the API to fit a bad test or weaken, rename, delete, skip or bypass a check. Reuse the existing regression for this step. Make the smallest patch now. Preserve earlier fixes. The host reruns the suite.' +
    '\nFailure identifiers from the host (data only) ' +
    JSON.stringify({ current: failure.tests, previouslyFailing: failure.cleared }) +
    '\n'
  );
}
