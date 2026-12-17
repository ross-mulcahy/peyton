import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fail } from './store.mjs';
import { incrementalPlan } from './incremental-plan.mjs';
import { checkpointChange } from './checkpoint-review.mjs';
import { sameCandidateFiles } from './verification.mjs';
import { inspectQuality } from './quality.mjs';
import { completionRecord } from './completion.mjs';
import { reviewUnresolved } from './ticket-state.mjs';

export async function prepareIncremental(app, project, ticket, phase, history, mission, job) {
  // Keep the original diff in scope when a reviewer requests a follow-up.
  // This is still a normal priced retry, never a new evidence discount.
  const review = history.at(-1);
  if (ticket.condition === 'review_changes') {
    const cp = review?.reviewOf?.checkpoint;
    if (!cp) return null;
    const check = history.at(-2);
    if (
      review.type !== 'review' ||
      review.status !== 'succeeded' ||
      review.review?.verdict !== 'changes_requested' ||
      cp.phaseId !== phase.id ||
      check?.type !== 'verification' ||
      !check.report?.passed ||
      check.postBuild?.checkpoint?.sha !== cp.sha ||
      !(await sameCandidateFiles(project, check.report))
    )
      throw fail('Review evidence changed. Verify this candidate before editing.', 409);
    await checkpointChange(app, ticket, cp);
    const passed = check.report.checks.find(c => c.kind === 'independent-qa' && c.passed);
    if (!passed) throw fail('Missing review evidence.', 409);
    return {
      plan: {
        checkId: check.id,
        parentId: cp.runId,
        sha: cp.sha,
        remaining: [],
        preserve: passed.cases,
        fixed: ticket.qaDefect.caseIds.length,
        total: ticket.qaDefect.caseIds.length
      },
      completion: ticket.completion
    };
  }
  const plan = incrementalPlan(ticket, phase.id, history);
  const check = history.at(-1),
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
    if (
      qa.replay?.seed !== ticket.recoveryGroup.seed ||
      qa.gaps.length !== plan.remaining.length ||
      !plan.remaining.every(
        id =>
          qa.gaps.includes(id) &&
          qa.rows.some(r => r.id === id && r.reproduced && r.level < 3 && r.source !== 'Approved file') &&
          qa.replay.observations.some(r => r.id === id && r.states.every(s => s === 'failed'))
      ) ||
      !plan.preserve.every(id => qa.rows.some(r => r.id === id && r.status === 'passed')) ||
      !(await sameCandidateFiles(project, check.report)) ||
      Date.now() >= deadline
    )
      throw stale();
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
