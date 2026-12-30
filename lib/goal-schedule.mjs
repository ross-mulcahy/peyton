import { managedFamily } from './goal-membership.mjs';
import { executionTickets } from './goal-structure.mjs';
import { localCapacity, dispatchCapacity, fleetCapacity } from './goal-fleet.mjs';
import { goalDependencies, goalDraft, goalTicketLimit, goalWorkerLimit } from './goal-plan.mjs';
import { missionTokens, runTokens } from './mission-budget.mjs';
import { capabilities } from './providers.mjs';
import { fail } from './store.mjs';
import { workBusy } from './work-busy.mjs';

const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const minimumShare = 32000;
export const goalWorkerCapacity = localCapacity;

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
  const drafts = executionTickets(plan);
  if (
    !plan.imported ||
    i < 0 ||
    ticket.id !== ids[i] ||
    ticket.goalRunId !== plan.id ||
    ticket.projectId !== project.id ||
    plan.projectId !== project.id ||
    ticket.revision !== 1 ||
    ticket.goalFinal !== (i === ids.length - 1) ||
    !!ticket.goalPreparation !== !!plan.restructures?.some(c => c.prepId === ticket.id) ||
    (ticket.goalGraph === true) !== Array.isArray(drafts[i].dependsOn) ||
    !same(ticket.dependencies, goalDependencies(drafts, ids, i))
  )
    return false;
  const draft = goalDraft(drafts[i], ticket.goalFinal, project);
  return (
    same(ticket.concurrent, draft.concurrent) &&
    ['title', 'requirements', 'acceptance', 'riskFirst'].every(k => (ticket[k] ?? '') === (draft[k] ?? '').trim())
  );
}

// Check the original edges, including indirect prerequisites. A ticket
// cannot overlap an ancestor even if an intermediate copy was verified.
function independent(plan, tickets) {
  const ids = plan.importedTicketIds;
  const drafts = executionTickets(plan);
  const active = new Set(tickets.map(t => t.id));
  const pending = tickets.flatMap(t => t.dependencies);
  const seen = new Set();
  while (pending.length) {
    const id = pending.pop();
    if (active.has(id)) return false;
    if (seen.has(id)) continue;
    seen.add(id);
    pending.push(...goalDependencies(drafts, ids, ids.indexOf(id)));
  }
  return true;
}

// Validate the running side once per store version and exact set of
// controllers. Candidate jobs and host limits still get a fresh check.
// A pause, new receipt, or worker settling invalidates this snapshot.
const activeReads = new WeakMap();
function checkedPeers(app, project, state, runIds) {
  const { store } = app;
  const version = store.version();
  const cached = activeReads.get(store);
  if (
    cached?.version === version &&
    cached.missionId === state.runId &&
    cached.plan.id === state.goalRunId &&
    cached.plan.projectId === project.id &&
    same(runIds, cached.runIds) &&
    same(state.ticketIds, cached.plan.importedTicketIds)
  )
    return cached;
  const ids = new Set();
  for (const id of runIds) {
    const run = store.get('runs', id);
    if (
      run.status !== 'running' ||
      !run.queueId ||
      run.projectId !== project.id ||
      run.missionId !== state.runId ||
      ids.has(run.ticketId) ||
      !['execute', 'review', 'verification'].includes(run.type) ||
      (run.type !== 'verification' && capabilities(run.provider).billing !== 'subscription')
    )
      return null;
    const job = store.get('queue', run.queueId);
    if (
      job.status !== 'running' ||
      job.activeRunId !== id ||
      job.missionId !== state.runId ||
      job.projectId !== project.id ||
      job.ticketId !== run.ticketId ||
      job.pauseRequested ||
      job.manualPause
    )
      return null;
    ids.add(run.ticketId);
  }
  const plan = store.get('runs', state.goalRunId);
  if (
    !same(state.ticketIds, plan.importedTicketIds) ||
    !same(project, plan.context.project) ||
    state.ticketIds.length > goalTicketLimit ||
    new Set(state.ticketIds).size !== state.ticketIds.length
  )
    return null;
  const peers = [...ids].map(id => store.get('tickets', id));
  if (
    !peers.every(
      t => !t.deletedAt && !t.restoredAt && matchesGoalTicket(plan, project, t, state.ticketIds.indexOf(t.id))
    )
  )
    return null;
  const checked = { version, missionId: state.runId, runIds, ids, peers, plan };
  activeReads.set(store, checked);
  return checked;
}

function runningGoal(project, state) {
  return (
    project.goalProject &&
    project.autonomy === 'L3' &&
    project.isolation === 'ticket' &&
    state?.goalRunId &&
    state.projectId === project.id &&
    state.status === 'running' &&
    state.level === 'L3' &&
    !state.ownerStopped &&
    state.limits.localWorkers &&
    state.limits.subscriptionOnly
  );
}

// Each active controller must trace back to a managed, isolated family.
// Only the candidate's own ticket runs participate in its dependency graph.
// A scope run, roadmap turn or delivery always takes an exclusive family slot.
function managedPeers(app, root, candidate = null, importing = false) {
  const { store } = app;
  const local = [];
  const owners = new Map();
  if (root) owners.set(root, candidate);
  const foreign = new Map();
  for (const [id, controller] of app.active) {
    if (!importing && controller.signal?.aborted) return null;
    const delivery = app.missionCheck;
    if (delivery && id === 'delivery:' + delivery.projectId && controller === delivery.controller) {
      const project = store.get('projects', delivery.projectId);
      const family = managedFamily(store, project);
      const state = app.autopilot.status(project.id);
      if (
        !family ||
        owners.has(family) ||
        state?.runId !== delivery.runId ||
        (!importing && (!runningGoal(project, state) || !state.packaging))
      )
        return null;
      owners.set(family, null);
      continue;
    }
    const run = store.get('runs', id);
    if (
      run.id !== id ||
      (!importing && run.status !== 'running') ||
      (run.type !== 'verification' && capabilities(run.provider).billing !== 'subscription')
    )
      return null;
    const project = store.get('projects', run.projectId);
    if (run.featureRoadmap) {
      const family = run.goalFamilyId;
      if (
        !family ||
        owners.has(family) ||
        run.type !== 'scope' ||
        !run.benchmarkTextOnly ||
        run.allowEdits ||
        project.workspace !== 'personal' ||
        !project.goalSelfHosted
      )
        return null;
      const care = store.get('local_settings', 'goal-care:' + family);
      if (care.projectId !== project.id || care.roadmapAt !== run.startedAt) return null;
      owners.set(family, null);
      continue;
    }
    const family = managedFamily(store, project);
    if (!family || (owners.has(family) && owners.get(family) !== project.id)) return null;
    if (run.type === 'scope') {
      if (owners.has(family) || !run.goal || run.ticketId || run.queueId || !same(run.context.project, project))
        return null;
      owners.set(family, null);
      continue;
    }
    if (!run.queueId || !run.missionId || !['execute', 'review', 'verification'].includes(run.type)) return null;
    owners.set(family, project.id);
    if (project.id === candidate) local.push(id);
    else {
      const group = foreign.get(project.id) ?? { project, ids: [] };
      group.ids.push(id);
      foreign.set(project.id, group);
    }
  }
  // An import only records an already paid-for plan. It can finish while
  // an unrelated job is settling or being cancelled, even under pressure.
  if (!importing)
    for (const { project, ids } of foreign.values()) {
      const state = app.autopilot.status(project.id);
      if (
        !runningGoal(project, state) ||
        state.packaging ||
        ids.length > project.goalWorkerCap ||
        !checkedPeers(app, project, state, ids)
      )
        return null;
    }
  return local;
}

export function canShareCoordinator(app, root, importing = false) {
  if (
    app.closing ||
    app.maintenance ||
    app.context7?.busy ||
    (!importing && (app.startingRun || app.active?.size >= dispatchCapacity(app)))
  )
    return false;
  if (!app.active) return !app.hasActive();
  try {
    return !!managedPeers(app, root, null, importing);
  } catch {
    return false;
  }
}

// Called exclusively by the host-only goal request path under reserveStart.
// The caller already owns the launch lock on the asynchronous rechecks.
export function allowPortfolioScope(app, projectId) {
  try {
    if (app.active.size >= dispatchCapacity(app) || app.closing || app.maintenance || app.context7?.busy) return false;
    const root = managedFamily(app.store, app.store.get('projects', projectId));
    return !!root && !!managedPeers(app, root);
  } catch {
    return false;
  }
}

// Two independently requested private apps may share idle capacity in
// one Space. Never mix paid reservations, project trees or permissions.
export function allowPrivateOverlap(app, projectId, objectiveId) {
  if (
    !projectId ||
    !objectiveId ||
    app.active?.size !== 1 ||
    app.maintenance ||
    app.closing ||
    app.context7?.busy ||
    app.queue.preferences().paused ||
    localCapacity() < 2
  )
    return false;
  try {
    const { store } = app;
    const [activeId] = app.active.keys();
    const active = store.get('runs', activeId);
    if (
      active.status !== 'running' ||
      active.projectId === projectId ||
      active.billing ||
      !['scope', 'execute', 'verification', 'review'].includes(active.type)
    )
      return false;
    const otherId =
      active.type === 'scope'
        ? active.automaticPlan?.objectiveId
        : active.queueId && store.get('tickets', active.ticketId).objectiveId;
    if (!otherId || otherId === objectiveId) return false;
    const eligible = (projectId, id) => {
      const project = store.get('projects', projectId);
      const goal = store.get('local_settings', id);
      if (
        !id.startsWith('project-objective:') ||
        goal.projectId !== projectId ||
        project.workspace !== goal.workspace ||
        !project.privateRequest ||
        !project.privateApp ||
        !project.path?.endsWith('/' + projectId + '/Source') ||
        project.autonomy !== 'L3' ||
        project.isolation !== 'ticket' ||
        project.folderAccess?.path !== project.path ||
        project.folderAccess?.mode !== 'read-write' ||
        !project.adoption ||
        goal.grantId !== null ||
        goal.journey !== 'generate' ||
        goal.repairOf ||
        goal.ownership?.parent ||
        !['queued', 'planning', 'building'].includes(goal.status) ||
        capabilities(goal.provider).billing !== 'subscription' ||
        !app.allowedProviders(goal.workspace).includes(goal.provider)
      )
        return null;
      return goal;
    };
    const source = eligible(active.projectId, otherId),
      target = eligible(projectId, objectiveId);
    return (
      !!source &&
      !!target &&
      source.workspace === target.workspace &&
      source.provider === target.provider &&
      (active.type === 'scope' ? source.runId === activeId : source.ticketIds?.includes(active.ticketId) === true)
    );
  } catch {
    return false;
  }
}

// An ordinary plan may only share the runner with its own isolated tickets.
// The launch lock still serializes preparation. Recheck after each await.
export function allowGoalOverlap(app, ticketId, queueId) {
  if (
    !ticketId ||
    !queueId ||
    !app.active.size ||
    app.active.size >= goalWorkerLimit ||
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
      job.ticketId === ticketId &&
      ['queued', 'blocked'].includes(job.status) &&
      !job.manualPause &&
      !job.pauseRequested
    ) {
      const ticket = store.get('tickets', ticketId);
      if (
        ticket.objectiveId &&
        ticket.projectId === job.projectId &&
        !ticket.deletedAt &&
        !ticket.restoredAt &&
        store.get('local_settings', ticket.objectiveId).ticketIds?.includes(ticket.id) &&
        allowPrivateOverlap(app, job.projectId, ticket.objectiveId)
      )
        return true;
    }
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
    if (!runningGoal(project, state) || state.packaging || state.runId !== job.missionId) return false;
    const root = project.goalFamilyId && managedFamily(store, project);
    if (project.goalFamilyId && !root) return false;
    const local = root ? managedPeers(app, root, project.id) : [...app.active.keys()];
    if (!local) return false;
    const target = store.get('tickets', ticketId);
    // Sample before taking the launch lock. Pressure during asynchronous
    // preparation is handled as contention at the final reservation below.
    if (project.goalWorkerCap && local.length >= project.goalWorkerCap) return false;
    if (root && app.active.size >= dispatchCapacity(app)) return false;
    if (root && target.concurrent && local.length && !hasSpareBudget(store, state)) return false;
    if (
      target.goalGraph &&
      !app.startingRun &&
      (app.active.size >= dispatchCapacity(app) || !hasSpareBudget(store, state))
    )
      return false;
    const checked = checkedPeers(app, project, state, local);
    if (
      !checked ||
      checked.ids.has(ticketId) ||
      target.deletedAt ||
      target.restoredAt ||
      !matchesGoalTicket(checked.plan, project, target, state.ticketIds.indexOf(ticketId))
    )
      return false;
    const { plan, peers } = checked;
    if (!peers.length) return !!root;
    const tickets = [target, ...peers];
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
  const project = app?.store?.get('projects', mission.projectId);
  const grant = project?.goalWorkerCap;
  const total = app?.active.size ?? 0;
  let local = total;
  if (project?.goalFamilyId) {
    local = history.filter(r => r.missionId === mission.runId && app.active.has(r.id)).length;
  }
  const shared = ticket.goalGraph || project?.goalFamilyId;
  if (shared && total >= dispatchCapacity(app)) throw workBusy();
  const forecast = project?.goalFamilyId && type === 'execute' ? fleetCapacity(app).workers : dispatchCapacity(app);
  const available = shared ? forecast - (total - local) : 2;
  const capacity = Math.min(grant ?? goalWorkerLimit, ticket.goalGraph ? available : Math.min(available, 2));
  if ((ticket.goalGraph || grant) && app && local >= capacity) throw workBusy();
  if (type === 'verification' || (!ticket.concurrent && !ticket.goalGraph))
    return mission.limits.maxTokens - missionTokens(mission, history);
  const { free, models, shares } = reservations(mission, history);
  // If a member of a pair started with only one available slot it may
  // have reserved the entire budget. Newly free host capacity does not
  // release that reservation until its controller settles.
  if (project?.goalFamilyId && local && !shares) throw workBusy();
  let slots = capacity - models;
  if (ticket.goalGraph) {
    const active = app ? local : models;
    const demand = app ? active + Math.max(1, app.queue.goalDemand(mission)) : goalWorkerLimit;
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
        if (delta < (parent.concurrent || parent.goalPreparation ? 1 : 0)) throw invalid();
        ancestors.set(id, delta);
        memo.set(id, ancestors);
      }
      for (const [key, delta] of memo.get(id)) increases.set(key, delta);
    }
    return increases;
  }
  return total(collect(ticket)) + (ticket.concurrent || ticket.goalPreparation ? 1 : 0);
}
