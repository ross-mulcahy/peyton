import { incrementalPlan } from './incremental-plan.mjs';
import { fail } from './store.mjs';
import { normalizedUsage } from './ai-usage.mjs';
import { createHash } from 'node:crypto';
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const outcomeScope = project =>
  digest([
    project.path,
    project.isolation,
    project.integration,
    project.testProfile,
    project.folderAccess,
    project.signing,
    project.runTimeLimitMinutes
  ]);
// Restrict model workers without revoking saved project grants.
// Local verification and independent host permits have their own authority.
export function workerProject(mission, ticketId, project) {
  return mission?.limits?.localWorkers === true &&
    mission.ticketIds.includes(ticketId) &&
    (mission.status === 'running' || mission.stopKind === 'waiting')
    ? { ...project, permissions: [], localWorkers: true }
    : project;
}

export function subscriptionOnly(mission, ticketId) {
  return (
    mission?.limits?.subscriptionOnly === true &&
    mission.ticketIds.includes(ticketId) &&
    (mission.status === 'running' || mission.stopKind === 'waiting')
  );
}

export function verificationAssessment(mission, ticketId) {
  return (
    mission?.level === 'L4' &&
    mission.status === 'running' &&
    mission.limits?.localWorkers === true &&
    subscriptionOnly(mission, ticketId)
  );
}

export function runTokens(run) {
  const raw = normalizedUsage((run.events ?? []).findLast(event => event.type === 'usage')?.usage);
  const usage = run.usage ? { ...raw, ...run.usage } : raw;
  return (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0);
}

// A provider may finish accounting after Stop. Bill only a positive delta
// from a carried run, even if its ticket was dropped from this continuation.
function charge(mission, run) {
  const prior = mission.budget?.charged?.[run.id];
  if (typeof prior === 'number') return Math.max(0, runTokens(run) - prior);
  return mission.ticketIds.includes(run.ticketId) && run.startedAt >= mission.startedAt ? runTokens(run) : 0;
}
export function ticketSpend(mission, runs, ticketId) {
  return runs
    .filter(r => r.ticketId === ticketId)
    .reduce((sum, r) => sum + charge(mission, r), mission.budget?.tickets?.[ticketId] ?? 0);
}
export function missionTokens(mission, runs) {
  return runs.reduce(
    (sum, r) => sum + charge(mission, r),
    (mission.budget?.spent ?? 0) + (mission.conflictRepair?.tokens ?? 0)
  );
}

export function workerAllowance(mission, runs, ticketId) {
  if (
    mission?.level !== 'L4' ||
    mission.status !== 'running' ||
    !mission.ticketIds.includes(ticketId) ||
    !mission.limits?.ticketTokens
  )
    return;
  const used = ticketSpend(mission, runs, ticketId);
  return Math.max(
    0,
    Math.min(mission.limits.ticketTokens - used, mission.limits.maxTokens - missionTokens(mission, runs))
  );
}
// Apply the reserve to a builder only. Local checks cost no model tokens
// and the reviewer can spend the remaining allowance on the tested diff.
export function turnAllowance(mission, runs, ticketId, building, incremental = false) {
  const available = workerAllowance(mission, runs, ticketId);
  if (!available) return available;
  // Prior reviews estimate the size of the next independent review. A
  // builder must leave room for it even if workers have project grants.
  const costs = runs
    .filter(r => r.ticketId === ticketId && r.type === 'review' && r.status === 'succeeded')
    .slice(-3)
    .map(runTokens);
  let reserve = Math.max(Math.min(100000, Math.floor(available * 0.4)), ...costs);
  if (incremental && building) {
    // Use observed project review costs for a new recovery ticket with no
    // reviewer history. Preserve space for a useful builder turn as well.
    const reviews = runs
      .filter(
        r => r.projectId === mission.projectId && r.type === 'review' && r.status === 'succeeded' && runTokens(r) > 0
      )
      .slice(-10)
      .map(runTokens)
      .sort((a, b) => a - b);
    const expected = reviews[Math.floor(reviews.length * 0.75)] ?? 48000;
    reserve = Math.max(reserve, 48000, Math.floor(available * 0.4), Math.min(expected, available - 48000));
  }
  const allowance = building ? available - reserve : available;
  const minimum =
    mission.limits.localWorkers && mission.limits.subscriptionOnly
      ? 48000
      : Math.min(48000, Math.floor(mission.limits.ticketTokens / 2));
  return allowance < minimum ? 0 : allowance;
}
export const ticketBudgetReason = 'Worker token allowance reached. Local checks and independent tickets can continue.';

// Subscription usage is reported at turn end. Use the actual price in tokens
// of the previous turn before dispatching another pass at the same work.
export function retryBudgetHold(mission, runs, ticket, phaseId, type) {
  if (
    mission?.level !== 'L4' ||
    mission.status !== 'running' ||
    !mission.limits ||
    !mission.ticketIds.includes(ticket.id) ||
    !['review', 'execute', 'decision'].includes(type)
  )
    return '';
  const repairing =
    type === 'execute' && mission.offlineRecovery && ticket.recoveryGroup && ticket.condition === 'checks_failed';
  const incremental = repairing && incrementalPlan(ticket, phaseId, runs);
  if (repairing && !incremental)
    return 'Repair held. The latest host checks do not prove a smaller, reproducible failure on this copy.';
  const available = turnAllowance(
    mission,
    runs,
    ticket.id,
    type === 'execute' &&
      !/^(?:automated |local )?(?:verify|verification|tests?|testing|qa)$/i.test(
        ticket.phases?.find(p => p.id === phaseId)?.name?.trim() ?? ''
      ),
    !!incremental
  );
  if (available === 0)
    return 'Insufficient worker allowance for another turn with verification headroom. Local checks remain available.';
  if (incremental) return '';
  const previous = runs.findLast(
    r =>
      r.ticketId === ticket.id &&
      r.revision === ticket.revision &&
      r.type === type &&
      r.phaseId === phaseId &&
      r.startedAt >= (mission.budget?.startedAt ?? mission.startedAt) &&
      runTokens(r) > 0
  );
  if (!previous) return '';
  const remaining = available ?? Math.max(0, mission.limits.maxTokens - missionTokens(mission, runs));
  const cost = runTokens(previous);
  return cost > remaining
    ? 'Retry held. The last attempt used ' +
        cost.toLocaleString('en') +
        ' tokens and only ' +
        remaining.toLocaleString('en') +
        ' remain. Independent checks can continue.'
    : '';
}

// A repaired ticket can continue the original mission without renewing its
// allowance or restarting unrelated tickets. Count every run since that mission.
export function missionBudgetAllows(mission, runs, clock = Date.now()) {
  if (!mission?.limits || !Number.isFinite(Date.parse(mission.startedAt))) return false;
  const tokens = missionTokens(mission, runs);
  return (
    clock - Date.parse(mission.budget?.startedAt ?? mission.startedAt) < mission.limits.maxMinutes * 60000 &&
    tokens < mission.limits.maxTokens
  );
}

// A continuation may narrow work but cannot renew the time, authority or
// ticket balances. Retain even the cost of tickets omitted from this pass.
export function carryBudget(prior, runId, project, ids, runs, limits, clock) {
  if (runId === undefined) return null;
  if (
    !runId ||
    prior?.runId !== runId ||
    prior.status !== 'stopped' ||
    prior.level !== 'L4' ||
    project.autonomy !== 'L4' ||
    prior.scope !== outcomeScope(project) ||
    !ids.every(id => prior.ticketIds.includes(id)) ||
    ['localWorkers', 'subscriptionOnly'].some(k => !!limits[k] !== !!prior.limits[k]) ||
    !missionBudgetAllows(prior, runs, clock) ||
    !prior.limits.ticketTokens
  )
    throw fail('Cannot continue this budget. Review the current scope and remaining limits.', 409);
  const tickets = { ...prior.budget?.tickets };
  const charged = { ...prior.budget?.charged };
  for (const id of prior.ticketIds) tickets[id] = ticketSpend(prior, runs, id);
  for (const r of runs)
    if (
      r.id &&
      (Object.hasOwn(charged, r.id) || (prior.ticketIds.includes(r.ticketId) && r.startedAt >= prior.startedAt))
    )
      charged[r.id] = Math.max(charged[r.id] ?? 0, runTokens(r));
  return {
    charged,
    origin: prior.budget?.origin ?? runId,
    previous: runId,
    startedAt: prior.budget?.startedAt ?? prior.startedAt,
    spent: missionTokens(prior, runs),
    tickets
  };
}

// Background verification may clear a waiting blocker but cannot revive a
// stopped mission, renew its budget or borrow a different execution scope.
export function recoveryAllowed(mission, project, ticketId, runs) {
  if (mission?.recovery && mission.status === 'running') return false;
  if (mission?.heldOnly && mission.status === 'running') return false;
  if (mission?.preflightHolds?.some(h => h.ticketId === ticketId)) return false;
  if (!mission?.ticketIds?.includes(ticketId))
    return !(mission?.scoped && (mission.status === 'running' || mission.stopKind === 'waiting'));
  return (
    (!mission.level || mission.level === project.autonomy) &&
    (mission.level !== 'L4' || mission.scope === outcomeScope(project)) &&
    (mission.status === 'running' ||
      (mission.status === 'stopped' &&
        mission.stopKind === 'waiting' &&
        mission.waiting?.some(w => w.ticketId === ticketId))) &&
    missionBudgetAllows(mission, runs)
  );
}
