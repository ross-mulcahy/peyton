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

function missionTokens(mission, runs) {
  return runs
    .filter(r => mission.ticketIds.includes(r.ticketId) && r.startedAt >= mission.startedAt)
    .reduce((sum, r) => sum + runTokens(r), mission.conflictRepair?.tokens ?? 0);
}

export function workerAllowance(mission, runs, ticketId) {
  if (
    mission?.level !== 'L4' ||
    mission.status !== 'running' ||
    !mission.ticketIds.includes(ticketId) ||
    !mission.limits?.ticketTokens
  )
    return;
  const used = runs
    .filter(r => r.ticketId === ticketId && r.startedAt >= mission.startedAt)
    .reduce((sum, r) => sum + runTokens(r), 0);
  return Math.max(
    0,
    Math.min(mission.limits.ticketTokens - used, mission.limits.maxTokens - missionTokens(mission, runs))
  );
}
// Apply the reserve to a builder only. Local checks cost no model tokens
// and the reviewer can spend the remaining allowance on the tested diff.
export function turnAllowance(mission, runs, ticketId, building) {
  const available = workerAllowance(mission, runs, ticketId);
  if (!available || !mission.limits.localWorkers || !mission.limits.subscriptionOnly) return available;
  const allowance = building ? available - Math.min(100000, Math.floor(available * 0.4)) : available;
  return allowance < 48000 ? 0 : allowance;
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
  const available = turnAllowance(
    mission,
    runs,
    ticket.id,
    type === 'execute' &&
      !/^(?:automated |local )?(?:verify|verification|tests?|testing|qa)$/i.test(
        ticket.phases?.find(p => p.id === phaseId)?.name?.trim() ?? ''
      )
  );
  if (available === 0)
    return 'Insufficient worker allowance for another turn with verification headroom. Local checks remain available.';
  const previous = runs.findLast(
    r =>
      r.ticketId === ticket.id &&
      r.revision === ticket.revision &&
      r.type === type &&
      r.phaseId === phaseId &&
      r.startedAt >= mission.startedAt &&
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
  return clock - Date.parse(mission.startedAt) < mission.limits.maxMinutes * 60000 && tokens < mission.limits.maxTokens;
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
