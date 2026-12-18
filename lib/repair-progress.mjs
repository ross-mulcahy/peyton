// Judge the host's ordered checks, never the worker's description of progress.
// A moved line, different temporary path or changed failure prose is not a win.
const failed = f => f.failures + f.errors;
const compile = f => f.cause === 'compiler error';
const step = f => f.step ?? (f.kind === 'connector-compatibility' ? Infinity : 0);
const names = f => [...new Set(f.tests)].sort();
const signature = f => JSON.stringify([f.kind, f.cause, names(f), compile(f) ? f.compilerErrors : failed(f)]);

export function checkProgress(history, next) {
  const prior = history.at(-1);
  if (!prior) return { advance: true, reason: 'First actionable local failure.' };
  const hold = reason => ({ advance: false, reason });
  if (
    history.some(f => (f.step == null || next.step == null || f.step === next.step) && signature(f) === signature(next))
  )
    return hold('A previous failure returned.');
  if (step(next) < step(prior) || (next.completedTests ?? 0) < (prior.completedTests ?? 0))
    return hold('A previously passing check or its test coverage was lost.');
  if (step(next) > step(prior) && (prior.step != null || next.kind === 'connector-compatibility')) {
    if ((next.completedTests ?? 0) < (prior.completedTests ?? 0) + (prior.total ?? 0))
      return hold('The earlier test coverage was not confirmed.');
    return { advance: true, reason: 'The previous check passed.' };
  }
  if (next.kind !== prior.kind || (prior.total && !(next.total >= prior.total)))
    return hold('Test coverage fell or could not be compared.');
  if (compile(prior)) {
    if (!compile(next) && next.total && failed(next) > 0)
      return { advance: true, reason: 'Compilation succeeded and tests reached a failure.' };
    if (compile(next) && next.compilerErrors > 0 && next.compilerErrors < prior.compilerErrors)
      return { advance: true, reason: 'Fewer compiler errors remain.' };
  } else if (
    !compile(next) &&
    next.total &&
    prior.total &&
    failed(next) > 0 &&
    failed(next) < failed(prior) &&
    next.errors <= prior.errors &&
    names(next).length === failed(next) &&
    names(next).every(n => names(prior).includes(n))
  ) {
    return { advance: true, reason: 'Fewer tests failed with coverage preserved.' };
  }
  return hold('No measurable improvement in the failing check.');
}

// Build 317 stored one diagnosed failure and its result, without an ordered
// history. An explicit new selection can start at a distinct compiler blocker
// in a changed file. Never count that coverage drop as automatic progress.
export function recovery(attempt) {
  const history = priorFailures(attempt);
  const next = attempt.failure;
  if (attempt.failedCheck && !history.length) return;
  if (
    !attempt.failureHistory &&
    attempt.failedCheck &&
    compile(next) &&
    !compile(history.at(-1)) &&
    next.locations.some(loc => attempt.files?.some(file => file.split('/').at(-1) === loc.split(':')[0]))
  )
    return { advance: true, selectedOnly: true, reason: 'A new selection is required for the saved compiler failure.' };
  return checkProgress(history, next);
}

export function priorFailures(attempt) {
  return attempt.failureHistory ?? (attempt.diagnosedFailure ? [attempt.diagnosedFailure] : []);
}

// Convert old receipts to their exact ordered branch ancestry.
export function ancestors(attempt) {
  return (
    attempt.steps ?? [
      ...(attempt.beforeReview ? [{ sha: attempt.beforeReview, kind: 'checks' }] : []),
      ...(attempt.reviewedFix ? [{ sha: attempt.reviewedFix, kind: 'review' }] : []),
      ...(attempt.failedCheck ? [{ sha: attempt.failedCheck, kind: 'checks' }] : [])
    ]
  );
}
