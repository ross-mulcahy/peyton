import os from 'node:os';
import { goalDependencies, goalDraft, goalTicketLimit } from './goal-plan.mjs';
import { missionTokens, runTokens } from './mission-budget.mjs';
import { capabilities } from './providers.mjs';
import { fail } from './store.mjs';
import { workBusy } from './work-busy.mjs';

const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const goalWorkers = 8;
const GiB = 2 ** 30;
const minimumShare = 32000;

// Keep a logical CPU and 1 GiB available for the host, with at most one
// slot per 2 GiB installed. Available memory includes reclaimable pages on
// macOS, where the unused page count alone can stay near zero all day.
export function goalWorkerCapacity() {
  try {
    const cores = os.availableParallelism(),
      total = os.totalmem(),
      available = process.availableMemory();
    if (![cores, total, available].every(Number.isSafeInteger)) return 1;
    return Math.max(
      1,
      Math.min(goalWorkers, cores - 1, Math.floor(total / (2 * GiB)), Math.floor(available / GiB) - 1)
    );
  } catch {
    return 1;
  }
}

// Count reported usage once and hold the unspent part of each reservation
// until its worker settles. A local check has no model reservation.
function reservations(mission, history) {
  let free = mission.limits.maxTokens - missionTokens(mission, history),
    models = 0;
  for (const run of history) {
    if (run.status !== 'running' || run.missionId !== mission.runId || run.type === 'verification') continue;
    if (!Number.isSafeInteger(run.tokenAllowance) || run.tokenAllowance < 1)
      throw fail('Missing concurrent token reservation.', 409);
    models++;
    free -= Math.max(0, run.tokenAllowance - runTokens(run));
  }
  // Never strand a small budget. The last worker may use all that remains.
  return { free, models, shares: Math.max(models ? 0 : 1, Math.floor(free / minimumShare)) };
}

// A pump can inspect dozens of blocked jobs. Reuse just the totals across
// those reads, invalidated by every write (including streamed usage).
const budgetReads = new WeakMap();
function hasSpareBudget(store, mission) {
  const version = store.version();
  const cached = budgetReads.get(store);
  if (cached?.version === version && cached.runId === mission.runId) return cached.spare;
  const { free, shares } = reservations(mission, store.where('runs', 'projectId', mission.projectId));
  const spare = free > 0 && shares > 0;
  budgetReads.set(store, { version, runId: mission.runId, spare });
  return spare;
}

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
    const target = store.get('tickets', ticketId);
    // Sample before taking the launch lock. Pressure during asynchronous
    // preparation is handled as contention at the final reservation below.
    if (
      target.goalGraph &&
      !app.startingRun &&
      (app.active.size >= goalWorkerCapacity() || !hasSpareBudget(store, state))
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
    const tickets = [...ids].map(id => (id === ticketId ? target : store.get('tickets', id)));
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

export function goalTurnBudget(mission, history, ticket, type, app = null) {
  const capacity = ticket.goalGraph ? goalWorkerCapacity() : 2;
  if (ticket.goalGraph && app?.active.size >= capacity) throw workBusy();
  if (type === 'verification' || (!ticket.concurrent && !ticket.goalGraph))
    return mission.limits.maxTokens - missionTokens(mission, history);
  const { free, models, shares } = reservations(mission, history);
  let slots = 2 - models;
  if (ticket.goalGraph) {
    const active = app?.active.size ?? models;
    const demand = app ? active + Math.max(1, app.queue.goalDemand(mission)) : goalWorkers;
    const width = ticket.goalFinal ? 1 : Math.min(capacity, demand);
    slots = Math.min(shares, width - models);
    if (app && active && (active >= width || slots < 1 || free < 1)) throw workBusy();
  }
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
