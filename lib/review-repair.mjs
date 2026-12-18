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
    source: trial.source,
    count: findings.length,
    digest: createHash('sha256')
      .update(JSON.stringify([run.review, trial.checks, trial.bundle.key]))
      .digest('hex')
  };
}
