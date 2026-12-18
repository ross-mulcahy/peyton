import { incrementalPlan, reviewedPlan } from './incremental-plan.mjs';
import { fail } from './store.mjs';
import { providerCapabilities } from './providers.mjs';
import { runUsage } from './ai-usage.mjs';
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
  const usage = runUsage(run);
  return (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0);
}

// A cache hit is still reported input. Separate it only for forecasts and
// reporting. Missing or invalid cache telemetry receives no discount.
export function tokenParts(run) {
  const usage = runUsage(run),
    input = usage?.inputTokens ?? 0,
    output = usage?.outputTokens ?? 0;
  const hit = usage?.cachedInputTokens;
  const cached = Number.isSafeInteger(hit) && hit > 0 && hit <= input ? hit : 0;
  return { cached, uncached: input - cached, output };
}
export function usageBreakdown(runs) {
  const sum = { cached: 0, uncached: 0, output: 0 };
  for (const run of runs) {
    const parts = tokenParts(run);
    sum.cached += parts.cached;
    sum.uncached += parts.uncached;
    sum.output += parts.output;
  }
  return sum;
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
const minimumTurn = 48000;

// Retain a review reserve and protect later steps. All calls on a step,
// including redirects and failed corrections, draw on the same release.
export function unitAllowance(mission, runs, ticketId, unit, available) {
  const remaining = workerAllowance(mission, runs, ticketId);
  if (!unit || remaining == null) return available;
  const cap = Math.min(mission.limits.ticketTokens, mission.limits.maxTokens);
  const reserve = Math.max(minimumTurn, Math.min(100000, Math.floor(cap * 0.4)));
  const later = Math.max(0, unit.total - unit.passed.length - 1);
  const protectedTokens = reserve + later * minimumTurn;
  const spent = runs
    .filter(
      r =>
        r.ticketId === ticketId &&
        r.unit?.key === unit.key &&
        r.unit.index === unit.index &&
        r.unit.repair === unit.repair &&
        r.startedAt >= (mission.budget?.startedAt ?? mission.startedAt)
    )
    .reduce((n, r) => n + runTokens(r), 0);
  const allowance = Math.min(
    available,
    remaining - protectedTokens,
    Math.max(minimumTurn, Math.ceil((cap - reserve) * 0.4)) - spent
  );
  return allowance >= minimumTurn ? allowance : 0;
}
const upperQuartile = values => values.sort((a, b) => a - b)[Math.floor(values.length * 0.75)] ?? 0;
const workSize = (plan, ticket) =>
  Math.max(1, plan?.openFindings || plan?.remaining?.length || ticket?.qaDefect?.caseIds?.length || 1);

// Estimate new work per outstanding case. Repeated context is a separate
// fixed cost for the turn; it is never multiplied by the number of cases.
export function forecastWork(runs, projectId, ticketId, units) {
  const recent = runs.filter(
    r => r.projectId === projectId && providerCapabilities[r.provider]?.billing === 'subscription' && runTokens(r) > 0
  );
  const edits = recent.filter(
    r =>
      r.type === 'execute' &&
      r.allowEdits &&
      r.sourceCheckpoint?.changed &&
      (r.status === 'succeeded' || workerYielded(r))
  );
  const own = edits.filter(r => r.ticketId === ticketId);
  const sample = (own.length ? own : edits).slice(-8);
  const fresh = upperQuartile(
    sample.map(r => {
      const { uncached, output } = tokenParts(r);
      return Math.ceil((uncached + output) / workSize(r.incremental, r.context?.ticket));
    })
  );
  const cached = upperQuartile(sample.map(r => tokenParts(r).cached));
  const reviews = recent.filter(r => r.type === 'review' && r.status === 'succeeded').slice(-10);
  const ownReviews = recent
    .filter(r => r.type === 'review' && r.ticketId === ticketId && r.status === 'succeeded')
    .slice(-3);
  const review = Math.max(minimumTurn, upperQuartile(reviews.map(runTokens)), ...ownReviews.map(runTokens));
  return { units, freshPerCase: fresh, cached, edit: fresh * units + cached, review, samples: sample.length };
}

// An offline mission has one writer. Hold back the correction and its
// second review through the first review. Once requested, release that
// reserve to the correction while continuing to protect the next review.
export function recoveryAllocation(mission, runs, ticket, phaseId, type, plan = undefined) {
  if (
    !mission?.offlineRecovery ||
    !mission.limits?.localWorkers ||
    !mission.limits.subscriptionOnly ||
    !ticket?.recoveryGroup ||
    !['execute', 'review'].includes(type)
  )
    return;
  const available = workerAllowance(mission, runs, ticket.id);
  if (available == null) return;
  const latest = runs.findLast(
    r => r.ticketId === ticket.id && r.phaseId === phaseId && r.revision === ticket.revision && r.type === 'execute'
  );
  const scope = type === 'review' ? latest?.incremental : plan;
  const correcting = !!scope?.reviewId || !!scope?.correctionOf;
  const estimate = forecastWork(runs, ticket.projectId, ticket.id, workSize(scope, ticket));
  const review = type === 'review';
  const ownMinimum = review ? Math.min(estimate.review, available) : minimumTurn;
  const reviewReserve = review ? 0 : Math.min(estimate.review, Math.max(minimumTurn, available - minimumTurn));
  const space = available - reviewReserve - ownMinimum;
  const correctionReserve =
    correcting || space < 2 * minimumTurn ? 0 : Math.min(space, Math.max(2 * minimumTurn, Math.floor(available * 0.2)));
  const room = available - reviewReserve - correctionReserve;
  const target = estimate.samples ? Math.max(minimumTurn, Math.ceil(estimate.edit * 1.25)) : room;
  const amount = review ? room : Math.min(room, target, Math.floor(available * 0.6));
  return {
    available,
    estimate,
    reviewReserve,
    correctionReserve,
    stage: review ? (correcting ? 're-review' : 'review') : correcting ? 'correction' : 'build',
    allowance: amount < minimumTurn ? 0 : amount
  };
}
export const explorationReason = 'Source exploration stopped before further reads.';
export const workerYielded = run =>
  run.status === 'cancelled' &&
  (run.error?.startsWith(ticketBudgetReason) || (run.unit && run.error?.startsWith(explorationReason)));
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
  const reviewed = type === 'execute' && mission.offlineRecovery && reviewedPlan(ticket, phaseId, runs);
  const incremental = reviewed || (repairing && incrementalPlan(ticket, phaseId, runs));
  if (repairing && !incremental)
    return 'Repair held. The latest host checks do not prove a smaller, reproducible failure on this copy.';
  const allocation = recoveryAllocation(mission, runs, ticket, phaseId, type, incremental);
  const available =
    allocation?.allowance ??
    turnAllowance(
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
  // A review of a newly tested correction is work on a different commit.
  if (
    type === 'review' &&
    allocation &&
    ticket.phases?.find(p => p.id === phaseId)?.reviewPending?.checkpoint &&
    allocation.stage === 're-review'
  )
    return '';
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
  // A new scoped step is not a replay of the preceding full build. The
  // dispatcher separately enforces the cumulative step ceiling.
  if (
    type === 'execute' &&
    mission.offlineRecovery &&
    previous.unit &&
    runs.some(
      r =>
        r.postBuild?.buildRunId === previous.id &&
        r.ticketId === ticket.id &&
        r.postBuild.checkpoint?.sha === previous.sourceCheckpoint?.sha &&
        (r.unitProgress || r.status === 'failed')
    )
  )
    return '';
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
