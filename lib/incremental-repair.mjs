import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fail } from './store.mjs';
import { matchFindings, reproducedCases } from './review-regressions.mjs';
import { incrementalPlan, reviewedPlan } from './incremental-plan.mjs';
import { checkpointChange } from './checkpoint-review.mjs';
import { sameCandidateFiles } from './verification.mjs';
import { inspectQuality } from './quality.mjs';
import { completionRecord } from './completion.mjs';
import { reviewUnresolved } from './ticket-state.mjs';

export async function prepareIncremental(app, project, ticket, phase, history, mission, job) {
  const reviewing = ticket.condition === 'review_changes';
  const review = reviewing ? history.at(-1) : null;
  if (reviewing && !review?.reviewOf?.checkpoint) return null;
  const plan = reviewing ? reviewedPlan(ticket, phase.id, history) : incrementalPlan(ticket, phase.id, history);
  const check = history.at(reviewing ? -2 : -1),
    original = app.store.get('projects', project.id);
  const stale = () =>
    fail('The failed candidate or its evidence changed. Run local recovery again before editing.', 409);
  if (
    !plan ||
    !mission?.offlineRecovery ||
    mission.status !== 'running' ||
    !mission.limits.localWorkers ||
    !mission.limits.subscriptionOnly ||
    !mission.ticketIds.includes(ticket.id) ||
    job.missionId !== mission.runId ||
    job.manualPause ||
    job.pauseRequested ||
    job.accessMode !== 'inherit' ||
    job.mode !== 'continue' ||
    job.id !== check.queueId ||
    reviewUnresolved(ticket) ||
    !original.integration ||
    original.autonomy !== 'L4' ||
    !project.localWorkers ||
    project.permissions.length ||
    JSON.stringify(check.context.project.testProfile) !== JSON.stringify(project.testProfile) ||
    JSON.stringify(check.context.project.signing) !== JSON.stringify(project.signing) ||
    !(await sameCandidateFiles(project, check.report))
  )
    throw stale();
  const checkpoint = { runId: plan.parentId, phaseId: phase.id, sha: plan.sha };
  const change = await checkpointChange(app, ticket, checkpoint);
  const deadline = Date.parse(mission.startedAt) + mission.limits.maxMinutes * 60000;
  const signal = AbortSignal.timeout(Math.max(1, Math.min(120000, deadline - Date.now())));
  const output = await mkdtemp(join(tmpdir(), 'peyton-replay-'));
  try {
    const qa = await inspectQuality(
      app,
      original,
      project.path,
      output,
      check.report.managedSource,
      check.report,
      signal,
      [ticket]
    );
    const candidates = reproducedCases(qa);
    const bindings = reviewing ? matchFindings(review.review, candidates) : [];
    const remaining = reviewing ? [...new Set(bindings.map(b => b.caseId))] : plan.remaining;
    if (
      qa.replay?.seed !== ticket.recoveryGroup.seed ||
      qa.gaps.some(id => !remaining.includes(id)) ||
      !remaining.every(id => candidates.some(c => c.id === id)) ||
      !plan.preserve.every(id => qa.rows.some(r => r.id === id && r.status === 'passed')) ||
      !(await sameCandidateFiles(project, check.report)) ||
      Date.now() >= deadline
    )
      throw stale();
    if (reviewing) {
      const issues = review.review.findings.flatMap((f, index) => {
        if (!['blocker', 'major'].includes(f.severity)) return [];
        return [
          {
            file: f.file,
            line: f.line,
            assertion: f.issue.slice(0, 600),
            correction: f.fix.slice(0, 500),
            test: bindings.find(b => b.index === index)?.caseId ?? null
          }
        ];
      });
      const repair = {
        sourceRunId: review.id,
        stage: 'reproduce',
        checkpoint: plan.sha,
        files: change.files.slice(0, 12),
        issues,
        remaining,
        preserve: plan.preserve.length
      };
      return {
        plan: { ...plan, bindings, remaining, regressionCases: remaining, total: plan.total + remaining.length },
        completion: { ...completionRecord(ticket, project, history, check), repair }
      };
    }
    const failures = qa.rows.filter(r => plan.remaining.includes(r.id));
    const repair = {
      sourceRunId: check.id,
      stage: 'reproduce',
      checkpoint: plan.sha,
      files: change.files.slice(0, 12),
      assertion: failures
        .map(r => r.title + ' — ' + r.detail)
        .join('\n')
        .slice(0, 1400),
      correction:
        plan.fixed +
        ' of ' +
        plan.total +
        ' original failures fixed. ' +
        plan.preserve.length +
        ' passing checks to preserve.',
      remaining: plan.remaining
    };
    return { plan, completion: { ...completionRecord(ticket, project, history, null), repair } };
  } finally {
    await rm(output, { recursive: true, force: true });
  }
}
