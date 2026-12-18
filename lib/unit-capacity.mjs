import { missionBudgetAllows, turnAllowance, workerAllowance, runTokens } from './mission-budget.mjs';

// The host may have to send a large context twice before the first edit.
// Size the first turn using measured pre-edit usage, including cache hits.
// Never loan from independent review or reset an existing correction cap.
export function fitUnit(run, mission, runs, promptBytes, clock = Date.now()) {
  const budget = run.unitBudget,
    unit = run.unit;
  if (
    !unit ||
    unit.repair ||
    !budget?.allowance ||
    budget.failure ||
    budget.stalled ||
    !mission?.offlineRecovery ||
    mission.runId !== run.missionId ||
    mission.status !== 'running' ||
    !mission.limits?.localWorkers ||
    !mission.limits.subscriptionOnly ||
    mission.ticketIds.length !== 1 ||
    mission.ticketIds[0] !== run.ticketId ||
    !missionBudgetAllows(mission, runs, clock) ||
    !Number.isSafeInteger(promptBytes) ||
    promptBytes < 1
  )
    return;
  const others = runs.filter(r => r.id !== run.id);
  const remaining = workerAllowance(mission, others, run.ticketId);
  const cap = Math.min(mission.limits.ticketTokens, mission.limits.maxTokens);
  const later = Math.max(0, unit.total - unit.index - 1);
  const room = Math.min(
    turnAllowance(mission, others, run.ticketId, true),
    remaining - budget.reviewReserve,
    Math.ceil((cap - budget.reviewReserve) * 0.5) - budget.stepSpent
  );
  const prior = others.findLast(
    r =>
      r.ticketId === run.ticketId &&
      r.unit?.key === unit.key &&
      r.unit.index === unit.index &&
      r.sourceCheckpoint?.changed === false &&
      r.status === 'cancelled' &&
      r.efficiency?.promptBytes > 0 &&
      runTokens(r) > 0
  );
  const context = Math.max(
    Math.ceil(promptBytes / 3) + 10000,
    prior ? Math.ceil(runTokens(prior) * Math.min(1.5, promptBytes / prior.efficiency.promptBytes)) : 0
  );
  // A single shared 24k buffer for outstanding checks allows one useful
  // turn even when later checks can be batched. The review reserve stays fixed.
  const forecast = Math.ceil(context * 3.5) + 8192;
  const ceiling = Math.max(budget.allowance, Math.min(room, remaining - budget.reviewReserve - (later ? 24000 : 0)));
  const allowance = Math.max(budget.allowance, Math.min(ceiling, forecast));
  return { ...budget, context, forecast, ceiling, allowance, borrowed: budget.borrowed + allowance - budget.allowance };
}

// A first process that consumed its slice reading may hand off once to
// a shell-free patch process. The cumulative limit includes its full usage.
export function patchCapacity(run, usage) {
  const budget = run.unitBudget;
  const used = usage?.inputTokens + usage?.outputTokens;
  if (
    !Number.isSafeInteger(used) ||
    used < 1 ||
    !budget?.ceiling ||
    budget.failure ||
    budget.ceiling < run.tokenAllowance ||
    run.unit?.repair ||
    !run.unit?.sha
  )
    return 0;
  const remaining = budget.ceiling - used;
  return remaining >= 48000 ? remaining : 0;
}
