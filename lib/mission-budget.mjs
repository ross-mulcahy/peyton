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

// A repaired ticket can continue the original mission without renewing its
// allowance or restarting unrelated tickets. Count every run since that mission.
export function missionBudgetAllows(mission, runs, clock = Date.now()) {
  if (!mission?.limits || !Number.isFinite(Date.parse(mission.startedAt))) return false;
  const tokens = runs
    .filter(run => mission.ticketIds.includes(run.ticketId) && run.startedAt >= mission.startedAt)
    .reduce((sum, run) => {
      const usage = {
        ...normalizedUsage((run.events ?? []).findLast(event => event.type === 'usage')?.usage),
        ...run.usage
      };
      return sum + (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
    }, mission.conflictRepair?.tokens ?? 0);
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
