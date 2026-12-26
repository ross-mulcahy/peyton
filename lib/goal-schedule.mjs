import { goalDependencies, goalDraft, goalTicketLimit } from './goal-plan.mjs';
import { missionTokens, runTokens } from './mission-budget.mjs';
import { capabilities } from './providers.mjs';
import { fail } from './store.mjs';

const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const goalWorkers = 4;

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
    (ticket.goalGraph === true) !== Array.isArray(plan.result.tickets[i].dependsOn) ||
    !same(ticket.dependencies, goalDependencies(plan.result.tickets, ids, i))
  )
    return false;
  const draft = goalDraft(plan.result.tickets[i], ticket.goalFinal, project);
  return (
    same(ticket.concurrent, draft.concurrent) &&
    ['title', 'requirements', 'acceptance', 'riskFirst'].every(k => (ticket[k] ?? '') === (draft[k] ?? '').trim())
  );
}

// Check the original edges, including indirect prerequisites. A ticket
// cannot overlap an ancestor even if an intermediate copy was verified.
function independent(plan, tickets) {
  const ids = plan.importedTicketIds;
  const active = new Set(tickets.map(t => t.id));
  const pending = tickets.flatMap(t => t.dependencies);
  const seen = new Set();
  while (pending.length) {
    const id = pending.pop();
    if (active.has(id)) return false;
    if (seen.has(id)) continue;
    seen.add(id);
    pending.push(...goalDependencies(plan.result.tickets, ids, ids.indexOf(id)));
  }
  return true;
}

// Only isolated tickets on a single imported plan may share the runner.
// The launch lock still serializes preparation. Recheck after each await.
export function allowGoalOverlap(app, ticketId, queueId) {
  if (
    !ticketId ||
    !queueId ||
    !app.active.size ||
    app.active.size >= goalWorkers ||
    app.context7?.busy ||
    app.closing ||
    app.maintenance ||
    (app.startingRun && app.startingRun.ticketId !== ticketId)
  )
    return false;
  try {
    const { store } = app;
    const job = store.get('queue', queueId);
    if (
      !job.missionId ||
      job.ticketId !== ticketId ||
      !['queued', 'blocked'].includes(job.status) ||
      job.pauseRequested ||
      job.manualPause
    )
      return false;
    const project = store.get('projects', job.projectId);
    const state = app.autopilot.status(project.id);
    if (
      !project.goalProject ||
      project.autonomy !== 'L3' ||
      project.isolation !== 'ticket' ||
      !state?.goalRunId ||
      state.status !== 'running' ||
      state.level !== 'L3' ||
      state.ownerStopped ||
      state.runId !== job.missionId ||
      !state.limits.localWorkers ||
      !state.limits.subscriptionOnly
    )
      return false;
    const ids = new Set([ticketId]);
    for (const id of app.active.keys()) {
      const running = store.get('runs', id);
      if (
        running.status !== 'running' ||
        !running.queueId ||
        running.projectId !== project.id ||
        running.missionId !== state.runId ||
        ids.has(running.ticketId) ||
        !['execute', 'review', 'verification'].includes(running.type) ||
        (running.type !== 'verification' && capabilities(running.provider).billing !== 'subscription')
      )
        return false;
      const activeJob = store.get('queue', running.queueId);
      if (
        activeJob.status !== 'running' ||
        activeJob.activeRunId !== id ||
        activeJob.missionId !== state.runId ||
        activeJob.projectId !== project.id ||
        activeJob.ticketId !== running.ticketId ||
        activeJob.pauseRequested ||
        activeJob.manualPause
      )
        return false;
      ids.add(running.ticketId);
    }
    const plan = store.get('runs', state.goalRunId);
    if (
      !same(state.ticketIds, plan.importedTicketIds) ||
      !same(project, plan.context.project) ||
      state.ticketIds.length > goalTicketLimit ||
      new Set(state.ticketIds).size !== state.ticketIds.length
    )
      return false;
    const tickets = [...ids].map(id => store.get('tickets', id));
    if (
      !tickets.every(
        t => !t.deletedAt && !t.restoredAt && matchesGoalTicket(plan, project, t, state.ticketIds.indexOf(t.id))
      )
    )
      return false;
    const [a, b] = tickets;
    if (a.goalGraph === true) return tickets.every(t => t.goalGraph === true) && independent(plan, tickets);
    return (
      tickets.length === 2 &&
      !b.goalGraph &&
      !!a.concurrent &&
      !!b.concurrent &&
      Math.abs(state.ticketIds.indexOf(a.id) - state.ticketIds.indexOf(b.id)) === 1 &&
      same(a.dependencies, b.dependencies)
    );
  } catch {
    return false;
  }
}

// Account for amounts already reported exactly once. Hold the unspent part
// of every other turn's allocation until its provider settles.
export function goalTurnBudget(mission, history, ticket, type) {
  const left = mission.limits.maxTokens - missionTokens(mission, history);
  if (type === 'verification' || (!ticket.concurrent && !ticket.goalGraph)) return left;
  const peers = history.filter(
    r =>
      r.status === 'running' && r.missionId === mission.runId && r.ticketId !== ticket.id && r.type !== 'verification'
  );
  const width = ticket.goalGraph ? (ticket.goalFinal ? 1 : goalWorkers) : 2;
  let free = left;
  for (const peer of peers) {
    if (!Number.isSafeInteger(peer.tokenAllowance) || peer.tokenAllowance < 1)
      throw fail('Missing concurrent token reservation.', 409);
    free -= Math.max(0, peer.tokenAllowance - runTokens(peer));
  }
  const slots = width - peers.length;
  if (slots < 1 || !Number.isSafeInteger(free) || free < slots)
    throw fail('No unreserved tokens remain for the concurrent ticket.', 409);
  return Math.floor(free / slots);
}

// Attribute only the increase over each ticket's own starting copy to that
// ticket. Union by ID so multiple paths through a diamond count it once.
export function goalTestFloor(store, project, ticket) {
  const inherited = project.inheritedTests ?? 0;
  const invalid = () => fail('Missing verified regression count.', 409);
  const total = increases => {
    let count = inherited;
    for (const n of increases.values()) count += n;
    if (!Number.isSafeInteger(count) || count < 0) throw invalid();
    return count;
  };
  const memo = new Map(),
    visiting = new Set([ticket.id]);
  function collect(node) {
    const increases = new Map();
    if (!Array.isArray(node.dependencies) || new Set(node.dependencies).size !== node.dependencies.length)
      throw invalid();
    for (const id of node.dependencies) {
      if (visiting.has(id)) throw invalid();
      if (!memo.has(id)) {
        if (visiting.size + memo.size >= goalTicketLimit) throw invalid();
        const parent = store.get('tickets', id);
        if (
          parent?.id !== id ||
          parent.projectId !== project.id ||
          parent.goalRunId !== ticket.goalRunId ||
          (parent.goalGraph === true) !== (ticket.goalGraph === true) ||
          !parent.verified?.tree ||
          !parent.verified?.checksRunId ||
          parent.verified.revision !== parent.revision
        )
          throw invalid();
        const run = store.get('runs', parent.verified.checksRunId);
        const check = run?.report?.checks?.[0],
          count = check?.tests?.count;
        if (
          run?.type !== 'verification' ||
          run.id !== parent.verified.checksRunId ||
          run.projectId !== project.id ||
          run.ticketId !== id ||
          run.revision !== parent.revision ||
          run.status !== 'succeeded' ||
          !run.report?.passed ||
          run.report.tree !== parent.verified.tree ||
          check?.kind !== 'test' ||
          !check.passed ||
          check.tests?.status !== 'observed' ||
          !Number.isSafeInteger(count) ||
          count < 1
        )
          throw invalid();
        visiting.add(id);
        const ancestors = collect(parent);
        visiting.delete(id);
        const delta = count - total(ancestors);
        if (delta < (parent.concurrent ? 1 : 0)) throw invalid();
        ancestors.set(id, delta);
        memo.set(id, ancestors);
      }
      for (const [key, delta] of memo.get(id)) increases.set(key, delta);
    }
    return increases;
  }
  return total(collect(ticket)) + (ticket.concurrent ? 1 : 0);
}
