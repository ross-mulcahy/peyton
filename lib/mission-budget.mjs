import { normalizedUsage } from './ai-usage.mjs';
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
    }, 0);
  return clock - Date.parse(mission.startedAt) < mission.limits.maxMinutes * 60000 && tokens < mission.limits.maxTokens;
}
