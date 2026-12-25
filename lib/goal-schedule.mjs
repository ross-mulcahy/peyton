import { goalDependencies, goalDraft } from './goal-plan.mjs';
import { missionTokens, runTokens } from './mission-budget.mjs';
import { fail } from './store.mjs';

const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);

export function matchesGoalTicket(plan, project, ticket, i) {
  const ids = plan.importedTicketIds;
  if (
    !plan.imported ||
    i < 0 ||
    ticket.id !== ids[i] ||
    ticket.goalRunId !== plan.id ||
    ticket.projectId !== project.id ||
    plan.projectId !== project.id ||
    ticket.revision !== 1 ||
    ticket.goalFinal !== (i === ids.length - 1) ||
    !same(ticket.dependencies, goalDependencies(plan.result.tickets, ids, i))
  )
    return false;
  const draft = goalDraft(plan.result.tickets[i], ticket.goalFinal, project);
  return (
    same(ticket.concurrent, draft.concurrent) &&
    ['title', 'requirements', 'acceptance', 'riskFirst'].every(k => (ticket[k] ?? '') === (draft[k] ?? '').trim())
  );
}

// Only the other member of the same imported pair may share the runner.
// The launch lock still serializes preparation. Recheck after each await.
export function allowGoalOverlap(app, ticketId, queueId) {
  if (!ticketId || !queueId || app.active.size !== 1 || app.context7?.busy || app.closing || app.maintenance)
    return false;
  try {
    const { store } = app;
    const [id] = app.active.keys();
    const running = store.get('runs', id);
    if (
      running.status !== 'running' ||
      !running.queueId ||
      !running.missionId ||
      running.ticketId === ticketId ||
      !['execute', 'review', 'verification'].includes(running.type)
    )
      return false;
    const project = store.get('projects', running.projectId);
    const state = app.autopilot.status(project.id);
    if (
      !project.goalProject ||
      project.autonomy !== 'L3' ||
      project.isolation !== 'ticket' ||
      !state?.goalRunId ||
      state.status !== 'running' ||
      state.runId !== running.missionId ||
      !state.limits.localWorkers ||
      !state.limits.subscriptionOnly
    )
      return false;
    const job = store.get('queue', queueId);
    const activeJob = store.get('queue', running.queueId);
    if (
      job.ticketId !== ticketId ||
      job.missionId !== state.runId ||
      !['queued', 'blocked'].includes(job.status) ||
      activeJob.status !== 'running' ||
      activeJob.activeRunId !== id ||
      activeJob.missionId !== state.runId ||
      activeJob.ticketId !== running.ticketId ||
      activeJob.pauseRequested ||
      job.pauseRequested
    )
      return false;
    const plan = store.get('runs', state.goalRunId);
    const a = store.get('tickets', ticketId),
      b = store.get('tickets', running.ticketId);
    const i = state.ticketIds.indexOf(a.id),
      j = state.ticketIds.indexOf(b.id);
    return (
      !!a.concurrent &&
      !!b.concurrent &&
      Math.abs(i - j) === 1 &&
      same(a.dependencies, b.dependencies) &&
      same(state.ticketIds, plan.importedTicketIds) &&
      same(project, plan.context.project) &&
      matchesGoalTicket(plan, project, a, i) &&
      matchesGoalTicket(plan, project, b, j)
    );
  } catch {
    return false;
  }
}

// Account for amounts already reported exactly once. Hold the unspent part
// of the other turn's allocation until its provider settles.
export function goalTurnBudget(mission, history, ticket, type) {
  const left = mission.limits.maxTokens - missionTokens(mission, history);
  if (!ticket.concurrent || type === 'verification') return left;
  const peer = history.find(
    r =>
      r.status === 'running' && r.missionId === mission.runId && r.ticketId !== ticket.id && r.type !== 'verification'
  );
  const available = peer ? left - Math.max(0, peer.tokenAllowance - runTokens(peer)) : Math.floor(left / 2);
  if (!Number.isSafeInteger(available) || available < 1)
    throw fail('No unreserved tokens remain for the concurrent ticket.', 409);
  return available;
}

// Both siblings inherit the same tests. Count them only once when joining.
// A sibling must add coverage, even when the shared parent has no tests.
export function goalTestFloor(store, project, ticket) {
  const inherited = project.inheritedTests ?? 0;
  const count = id => {
    if (!id) return inherited;
    const parent = store.get('tickets', id);
    const tests = store.get('runs', parent.verified.checksRunId).report.checks[0]?.tests?.count;
    if (!Number.isSafeInteger(tests) || tests < 1) throw fail('Missing verified regression count.', 409);
    return tests;
  };
  const [a, b] = ticket.dependencies;
  if (!b) return count(a) + (ticket.concurrent ? 1 : 0);
  const common = count(store.get('tickets', a).dependencies[0]);
  return count(a) + count(b) - common;
}
