import { comparableFailure } from './check-environment.mjs';
import { ancestors, priorFailures, recovery } from './repair-progress.mjs';
import { createHash } from 'node:crypto';
import { blockingFindings, codeReviewVersion, observationOnly } from './code-review.mjs';
import { safeExcerpt } from './build-source.mjs';
import { editable } from './repair-focus.mjs';
import { runTokens } from './mission-budget.mjs';

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Only an actual rejection of the first locally tested correction can supply
// work. The mission plan carries a digest, never the reviewer's prose.
export function reviewTarget(store, project, ticket, original, attempt) {
  const key = original.boundary.key;
  if (
    !attempt ||
    attempt.stage !== 'independent review' ||
    attempt.status !== 'held' ||
    attempt.interrupted ||
    attempt.unsafe ||
    attempt.previousReview ||
    attempt.projectId !== project.id ||
    attempt.ticketId !== ticket.id ||
    attempt.proof?.status !== 'passed' ||
    !attempt.reviewRunId ||
    !attempt.checkpoint?.sha
  )
    return;
  const trial = store.all('local_settings').find(r => r.id === 'working-copy:trial:' + key);
  if (
    !trial?.passed ||
    trial.projectId !== project.id ||
    trial.correction?.key !== key ||
    trial.correction.parent !== original.checkpoint.sha ||
    trial.correction.reviewedFix ||
    trial.correction.runId !== attempt.runId ||
    trial.reviewRunId !== attempt.reviewRunId ||
    !same(trial.checkpoint, attempt.checkpoint) ||
    !same(trial.plan, original.plan) ||
    !same(trial.pinned, original.pinned) ||
    !same(trial.checks, attempt.checks) ||
    trial.bundle?.build !== attempt.build ||
    !/^[a-f0-9]{64}$/.test(trial.source)
  )
    return;
  const run = store.where('runs', 'ticketId', ticket.id).find(r => r.id === trial.reviewRunId);
  if (
    run?.type !== 'review' ||
    run.status !== 'succeeded' ||
    !runTokens(run) ||
    run.projectId !== project.id ||
    run.revision !== ticket.revision ||
    run.phaseId !== trial.plan.phaseId ||
    run.missionId !== attempt.missionId ||
    run.verificationRepair !== key ||
    run.benchmarkTextOnly !== true ||
    run.allowEdits !== false ||
    run.reviewOf?.workingCopy !== trial.checkpoint.sha ||
    run.reviewOf.base !== original.checkpoint.sha ||
    run.reviewOf.version !== codeReviewVersion ||
    run.reviewOf.round !== 1 ||
    run.verificationRoute ||
    run.review?.verdict !== 'changes_requested' ||
    !Array.isArray(run.review.findings) ||
    !Array.isArray(run.review.criteria) ||
    observationOnly(ticket, run.review)
  )
    return;
  const findings = blockingFindings(run.review);
  if (
    !findings.length ||
    !findings.every(
      f =>
        project.testProfile.sources.includes(f.file) &&
        editable(f.file) &&
        safeExcerpt(f.file, '') &&
        Number.isSafeInteger(f.line) &&
        f.line >= 0 &&
        f.issue?.trim() &&
        f.fix?.trim()
    )
  )
    return;
  return {
    runId: run.id,
    missionId: run.missionId,
    reviewedFix: trial.checkpoint.sha,
    ...(trial.correction.failedCheck ? { beforeReview: trial.correction.failedCheck } : {}),
    source: trial.source,
    count: findings.length,
    digest: createHash('sha256')
      .update(JSON.stringify([run.review, trial.checks, trial.bundle.key, ancestors(attempt), priorFailures(attempt)]))
      .digest('hex')
  };
}

// Older attempts saved only the failed step. Require a verified Git draft
// and reproduce that failure offline before allowing a new editor.
export function failedTarget(store, p, t, original, attempt) {
  if (
    !attempt ||
    attempt.stage !== 'local checks' ||
    attempt.status !== 'held' ||
    attempt.interrupted ||
    attempt.unsafe ||
    attempt.projectId !== p.id ||
    attempt.ticketId !== t.id ||
    !attempt.checkpoint?.sha ||
    attempt.reviewRunId
  )
    return;
  const legacy =
    !attempt.source &&
    !attempt.failure &&
    attempt.verifiedDraft &&
    attempt.verifiedDraft === attempt.draft?.sha &&
    attempt.draft.testsOnly === false &&
    p.testProfile.commands.some(
      c => ['build', 'test'].includes(c.kind) && attempt.reason === 'Reconciled checks incomplete. ' + c.name
    );
  if (!legacy && !attempt.failure?.repairable) return;
  if (legacy && (attempt.failedCheck || attempt.beforeReview)) return;
  const progress = !legacy && recovery(attempt);
  if (!legacy && !progress?.advance) return;
  const source = legacy ? attempt.draft.source : attempt.source;
  if (!/^[a-f0-9]{64}$/.test(source)) return;
  const runs = store.where('runs', 'ticketId', t.id);
  const run = runs.find(r => r.id === attempt.runId);
  if (
    run?.type !== 'execute' ||
    run.revision !== t.revision ||
    run.projectId !== p.id ||
    run.verificationRepair !== original.boundary.key ||
    !runTokens(run) ||
    (!attempt.verifyOnly && run.missionId !== attempt.missionId) ||
    !(run.status === 'succeeded' || (run.status === 'cancelled' && run.allowanceReached))
  )
    return;
  let review;
  if (attempt.reviewedFix) {
    const previous = runs.find(r => r.id === attempt.previousReview);
    if (!previous) return;
    const archive = store.all('local_settings').find(r => r.id === attempt.id + ':prior:' + previous.missionId);
    review = reviewTarget(store, p, t, original, archive);
    if (
      !review ||
      review.reviewedFix !== attempt.reviewedFix ||
      review.runId !== previous.id ||
      review.beforeReview !== attempt.beforeReview
    )
      return;
  }
  return {
    runId: run.id,
    missionId: attempt.missionId,
    failedCheck: attempt.checkpoint.sha,
    ...(progress?.selectedOnly ? { selectedOnly: true } : {}),
    ...(attempt.beforeReview ? { beforeReview: attempt.beforeReview } : {}),
    source,
    ...(review ? { reviewedFix: review.reviewedFix, previousReview: review.runId, count: review.count } : {}),
    digest: createHash('sha256')
      .update(
        JSON.stringify([
          attempt.failure ?? attempt.reason,
          review?.digest,
          attempt.checkpoint,
          ancestors(attempt),
          priorFailures(attempt)
        ])
      )
      .digest('hex')
  };
}

// A budget yield with no edit can hide the last tested checkpoint. Recover
// only its pinned parent, once, on a fresh selection with richer diagnostics.
export function stalledTarget(store, p, t, original, paused) {
  if (
    paused?.stage !== 'implementation' ||
    paused.status !== 'held' ||
    paused.interrupted ||
    paused.unsafe ||
    !paused.yielded ||
    paused.draft ||
    paused.checkpoint ||
    paused.focusedRetry ||
    paused.verifyOnly ||
    !paused.failedCheck ||
    paused.projectId !== p.id ||
    paused.ticketId !== t.id ||
    !comparableFailure(paused.diagnosedFailure)
  )
    return;
  const run = store.where('runs', 'ticketId', t.id).find(r => r.id === paused.runId);
  if (
    run?.type !== 'execute' ||
    run.status !== 'cancelled' ||
    !run.allowanceReached ||
    !runTokens(run) ||
    run.projectId !== p.id ||
    run.revision !== t.revision ||
    run.missionId !== paused.missionId ||
    run.verificationRepair !== original.boundary.key ||
    run.failedCheck !== paused.failedCheck ||
    run.phaseId !== original.plan.phaseId ||
    run.previousReview !== paused.previousReview
  )
    return;
  const parents = store
    .all('local_settings')
    .filter(
      s =>
        s.id.startsWith(paused.id + ':prior:') &&
        s.id === paused.id + ':prior:' + s.missionId + ':failed:' + paused.failedCheck &&
        s.runId === paused.resumedFrom
    );
  if (parents.length !== 1) return;
  const parent = { ...parents[0], id: paused.id };
  if (
    parent.checkpoint?.sha !== paused.failedCheck ||
    parent.source !== paused.diagnosis?.source ||
    !same(parent.failure, paused.diagnosedFailure) ||
    parent.previousReview !== paused.previousReview ||
    parent.reviewedFix !== paused.reviewedFix ||
    !same([...ancestors(parent), { sha: paused.failedCheck, kind: 'checks' }], paused.steps) ||
    !same([...priorFailures(parent), parent.failure], paused.failureHistory)
  )
    return;
  const target = failedTarget(store, p, t, original, parent);
  if (!target) return;
  return {
    parent,
    resume: {
      ...target,
      selectedOnly: true,
      stalledRun: paused.runId,
      digest: createHash('sha256')
        .update(JSON.stringify([target.digest, paused.runId, paused.missionId, runTokens(run)]))
        .digest('hex')
    }
  };
}
