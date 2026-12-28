import { portfolioBusy } from './goal-portfolio.mjs';
import { managedFamily } from './goal-membership.mjs';
import { missionTokens, runTokens, ticketBudgetReason, missionBudgetAllows } from './mission-budget.mjs';
import { goalProvider, goalBudgetKnown } from './goal-delivery.mjs';
import { planSignature } from './queue.mjs';

// A read-only reviewer can yield on the forecast for its next tool call.
// Only the exact checked final edit can use the unused balance for one
// independent, tools-off review. A failed edit never qualifies.
export function remainingReview({ state, job, ticket, review, checks, build, remaining }) {
  const phase = ticket?.phases?.[0],
    pending = phase?.reviewPending;
  if (
    !pending ||
    ticket.phases.length !== 1 ||
    !ticket.goalFinal ||
    ticket.goalRunId !== state.goalRunId ||
    ticket.condition !== 'review_pending' ||
    ticket.status !== 'ready' ||
    ticket.revision !== 1 ||
    ticket.restoredAt ||
    ticket.workCopy?.status !== 'active' ||
    ticket.verified ||
    ticket.executionBlocker ||
    job.status !== 'paused' ||
    job.mode !== 'continue' ||
    job.accessMode !== 'inherit' ||
    job.waitingOn !== 'external' ||
    !job.budgetHeld ||
    job.autopilotPaused ||
    job.manualPause ||
    job.approval ||
    job.pauseRequested ||
    job.restoredAt ||
    job.missionId !== state.runId ||
    job.activeRunId !== review?.id ||
    job.runIds?.at(-1) !== review?.id ||
    review?.type !== 'review' ||
    review.status !== 'cancelled' ||
    review.error !== ticketBudgetReason ||
    review.allowEdits !== false ||
    review.benchmarkTextOnly ||
    review.review ||
    review.reviewOf?.truncated !== false ||
    review.reviewOf.checksRunId !== pending.checksRunId ||
    review.reviewOf.buildRunIds?.at(-1) !== pending.buildRunId ||
    pending.revision !== ticket.revision ||
    checks?.id !== pending.checksRunId ||
    checks?.type !== 'verification' ||
    checks.status !== 'succeeded' ||
    !checks.report?.passed ||
    build?.id !== pending.buildRunId ||
    build?.type !== 'execute' ||
    build.status !== 'succeeded' ||
    !build.goalChange?.after ||
    checks.report.tree !== build.goalChange.after ||
    ![review, checks, build].every(
      r =>
        r.ticketId === ticket.id &&
        r.queueId === job.id &&
        r.missionId === state.runId &&
        r.phaseId === phase.id &&
        r.revision === ticket.revision
    ) ||
    !runTokens(review) ||
    !Number.isSafeInteger(remaining) ||
    remaining < 32000 ||
    !Number.isSafeInteger(review.efficiency?.promptBytes) ||
    review.efficiency.promptBytes <= 0 ||
    review.efficiency.promptBytes > remaining * 1.5
  )
    return;
  return { reviewId: review.id, ticketId: ticket.id, checksRunId: checks.id, buildRunId: build.id };
}

export function reviewContinuation(app, state, now) {
  if (
    !state.goalRunId ||
    state.reviewContinuation ||
    state.ownerStopped ||
    state.level !== 'L3' ||
    !state.scoped ||
    state.delivery ||
    !state.limits?.subscriptionOnly ||
    !state.limits.localWorkers ||
    state.waiting?.length !== 1 ||
    state.waiting[0].on !== 'external' ||
    !state.waiting[0].reason?.startsWith(ticketBudgetReason) ||
    state.status !== 'stopped' ||
    state.stopKind !== 'stopped' ||
    !state.stopReason?.startsWith('Build held. ') ||
    app.closing ||
    app.maintenance ||
    app.writesInFlight ||
    !app.hasActive ||
    app.hasActive() ||
    app.queue.preferences().paused
  )
    return;
  const { store } = app;
  const { ticketId, jobId } = state.waiting[0];
  const project = store.all('projects').find(p => p.id === state.projectId);
  if (!project) return;
  const family = managedFamily(store, project);
  if (
    !family ||
    family === project.id ||
    portfolioBusy(app, family) ||
    !store.all('local_settings').find(r => r.id === 'goal-care:' + family)?.enabled ||
    state.ticketIds.at(-1) !== ticketId
  )
    return;
  const ticket = store.all('tickets').find(t => t.id === ticketId),
    job = app.queue.current(ticketId);
  if (
    job?.id !== jobId ||
    job?.projectId !== project.id ||
    ticket?.projectId !== project.id ||
    job.signature !== planSignature(ticket, project) ||
    !(Date.parse(job.updatedAt) <= Date.parse(state.stoppedAt)) ||
    !(Date.parse(state.stoppedAt) <= now)
  )
    return;
  const history = store.where('runs', 'projectId', project.id);
  if (
    !goalBudgetKnown(state, history) ||
    !missionBudgetAllows(state, history, now) ||
    history.some(r => r.status === 'running')
  )
    return;
  const review = history.find(r => r.id === job.activeRunId);
  if (
    !review ||
    history.some(
      r => r.ticketId === ticketId && r.id !== review.id && !(Date.parse(r.endedAt) <= Date.parse(review.startedAt))
    ) ||
    review.provider !== goalProvider(app, 'personal')
  )
    return;
  const pending = ticket.phases?.[0]?.reviewPending;
  const next = remainingReview({
    state,
    job,
    ticket,
    review,
    checks: history.find(r => r.id === pending?.checksRunId),
    build: history.find(r => r.id === pending?.buildRunId),
    remaining: state.limits.maxTokens - missionTokens(state, history)
  });
  if (next) return { job, next };
}
