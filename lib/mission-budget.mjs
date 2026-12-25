import { defectEvidence, stepHistory } from './unit-defects.mjs';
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

const reviewFunds = cap => Math.max(minimumTurn, Math.min(100000, Math.floor(cap * 0.4)));

// Automatic diagnosis can be picked up just after an exhausted queue stops.
// Bind it to that mission's unspent time and tokens before starting a provider.
export function guidanceBudget(state, runs, ticketId, missionId, time = Date.now()) {
  if (!missionId) return;
  const unavailable = () => {
    throw fail('Automatic guidance held. The original mission has no available diagnosis budget.', 409);
  };
  if (
    state?.runId !== missionId ||
    state.level !== 'L4' ||
    state.ownerStopped ||
    !['running', 'stopped'].includes(state.status) ||
    !state.ticketIds.includes(ticketId) ||
    !state.limits?.ticketTokens ||
    !state.limits.maxTokens ||
    !state.limits.maxMinutes
  )
    return unavailable();
  const ms = Date.parse(state.budget?.startedAt ?? state.startedAt) + state.limits.maxMinutes * 60000 - time;
  const cap = Math.min(state.limits.maxTokens, state.limits.ticketTokens);
  const remaining = workerAllowance({ ...state, status: 'running' }, runs, ticketId);
  const allowance = Math.min(48000, remaining - reviewFunds(cap));
  if (!Number.isFinite(ms) || ms <= 0 || !Number.isSafeInteger(allowance) || allowance < 24000) return unavailable();
  return { missionId, allowance, ms: Math.min(ms, 300000) };
}

const correctionMinimum = 32000;
export const correctionHold =
  'Correction held. Local checks show repeated failures, reduced coverage or insufficient evidence of progress.';
export const unitBudgetHold = 'Implementation step held to protect later work and independent review.';

// Only a changed implementation followed immediately by its own local check
// can unlock a correction. Unstructured logs and worker claims are never proof.
function failedStep(history) {
  const build = history.at(-2),
    check = history.at(-1),
    point = check?.postBuild?.checkpoint;
  if (
    !build?.unit ||
    build.type !== 'execute' ||
    !build.allowEdits ||
    (!workerYielded(build) && build.status !== 'succeeded') ||
    build.failureKind ||
    build.testIntegrity?.passed === false ||
    !build.sourceCheckpoint?.changed ||
    !point ||
    point.runId !== build.id ||
    point.sha !== build.sourceCheckpoint.sha ||
    !/^[a-f0-9]{40}$/.test(point.sha) ||
    point.phaseId !== build.phaseId ||
    check.type !== 'verification' ||
    check.status !== 'failed' ||
    check.report?.passed !== false ||
    check.postBuild.buildRunId !== build.id ||
    check.projectId !== build.projectId ||
    check.ticketId !== build.ticketId ||
    check.phaseId !== build.phaseId ||
    check.revision !== build.revision ||
    !build.queueId ||
    check.queueId !== build.queueId ||
    !build.missionId ||
    check.missionId !== build.missionId ||
    !build.context?.project?.localWorkers ||
    check.context?.project?.path !== build.context.project.path ||
    !Array.isArray(check.report.checks)
  )
    return;
  const failures = check.report.checks.filter(c => !c.passed);
  if (failures.length !== 1) return;
  const failed = failures[0],
    detail = failed.failure;
  if (!detail?.repairable || !(failed.exitCode > 0) || detail.kind !== failed.kind) return;
  const tests =
    failed.kind === 'test' &&
    failed.tests?.status === 'observed' &&
    Number.isSafeInteger(failed.tests.count) &&
    failed.tests.count > 0 &&
    detail.tests?.length;
  const compiler = failed.kind === 'build' && detail.cause === 'compiler error' && detail.locations?.length;
  if (!tests && !compiler) return;
  const count = compiler ? detail.compilerErrors : (detail.failures ?? 0) + (detail.errors ?? 0) || detail.tests.length;
  if (!Number.isSafeInteger(count) || count < 1 || count > 6) return;
  const evidence = defectEvidence(history, build, check, failed, count);
  if (!evidence) return;
  return { build, check, evidence };
}

// Only a measured improvement on the current correction can extend the
// normal post-build retry limit. The dispatcher still checks all budgets.
export function unitRepairProgress(history, run, mission) {
  if (
    !mission?.offlineRecovery ||
    mission.status !== 'running' ||
    mission.level !== 'L4' ||
    !mission.limits?.localWorkers ||
    !mission.limits.subscriptionOnly ||
    mission.ticketIds?.length !== 1 ||
    mission.ticketIds[0] !== run.ticketId ||
    !mission.runId ||
    mission.runId !== run.missionId ||
    history.at(-1)?.id !== run.id
  )
    return false;
  return !!failedStep(stepHistory(history))?.build.unitBudget?.failure;
}

export const checkAttemptsHold = phase =>
  `Peyton's checks failed ${phase.checkFailures} times after ${phase.name}. Inspect the saved check output before resuming.`;

export function heldUnitRepair(history, job, ticket, phase, project, prior) {
  if (
    ticket.status !== 'ready' ||
    ticket.condition !== 'checks_failed' ||
    prior?.ownerStopped ||
    job.manualPause ||
    job.pauseRequested ||
    !prior?.offlineRecovery ||
    prior.status !== 'stopped' ||
    prior.scope !== outcomeScope(project) ||
    prior.runId !== job.missionId ||
    prior.ticketIds?.length !== 1 ||
    prior.ticketIds[0] !== ticket.id
  )
    return;
  const repair = failedStep(stepHistory(history));
  if (!repair) return;
  const { build, check } = repair;
  const progressed =
    job.reason === correctionHold &&
    !job.activeRunId &&
    job.waitingOn === 'failure' &&
    repair.evidence.assertion?.mode === 'advance';
  const exhausted =
    job.waitingOn === 'owner' &&
    job.activeRunId === check.id &&
    phase.checkFailures > 2 &&
    job.reason === checkAttemptsHold(phase) &&
    build.unitBudget?.failure;
  if (
    !progressed &&
    !exhausted &&
    (job.reason !== unitBudgetHold || job.activeRunId || (job.waitingOn && job.waitingOn !== 'failure'))
  )
    return;
  if (
    check.missionId !== prior.runId ||
    check.queueId !== job.id ||
    check.phaseId !== phase.id ||
    check.revision !== ticket.revision ||
    check.ticketId !== ticket.id ||
    check.projectId !== project.id ||
    build.context.project.path !== ticket.workCopy?.path ||
    build.context.ticket?.acceptance !== ticket.acceptance ||
    build.context.ticket?.requirements !== ticket.requirements
  )
    return;
  return {
    runId: history.at(-1).id,
    verificationId: check.id,
    sha: build.sourceCheckpoint.sha,
    phaseId: phase.id,
    preflight: true,
    unitCorrection: true,
    ...(repair.evidence.conflict ? { contractRecovery: true } : {}),
    ...(repair.evidence.production ? { production: true } : {}),
    ...(progressed
      ? { assertion: { from: repair.evidence.assertion.from.line, to: repair.evidence.assertion.to.line } }
      : {})
  };
}

// Start with the existing step envelope. Verified progress lets later work
// share the remaining implementation balance. The review reserve never moves.
export function unitAllocation(mission, runs, ticketId, unit, available) {
  const remaining = workerAllowance(mission, runs, ticketId);
  if (!unit || remaining == null) return;
  const cap = Math.min(mission.limits.ticketTokens, mission.limits.maxTokens);
  const reviewReserve = reviewFunds(cap);
  const later = Math.max(0, unit.total - unit.passed.length - 1);
  const history = stepHistory(runs.filter(r => r.ticketId === ticketId));
  const attempts = history.filter(
    r =>
      r.unit?.key === unit.key &&
      r.unit.index === unit.index &&
      r.unit.repair === unit.repair &&
      r.startedAt >= (mission.budget?.startedAt ?? mission.startedAt)
  );
  const spent = attempts.reduce((n, r) => n + runTokens(r), 0);
  const corrections = attempts.filter(r => r.unitBudget?.failure && !r.unitBudget?.localComparison);
  const correctionSpent = corrections.reduce((n, r) => n + runTokens(r), 0);
  const baseCap = Math.min(240000, Math.floor((cap - reviewReserve) / 2));
  const room = Math.max(0, Math.min(available, remaining - reviewReserve));
  const stepCap = Math.max(minimumTurn, Math.ceil((cap - reviewReserve) * 0.4));
  const original = Math.max(0, Math.min(room, remaining - reviewReserve - later * minimumTurn, stepCap - spent));
  const scoped =
    mission.offlineRecovery &&
    mission.limits.localWorkers &&
    mission.limits.subscriptionOnly &&
    mission.ticketIds.length === 1 &&
    mission.ticketIds[0] === ticketId;
  const parent = history.at(-2),
    check = history.at(-1);
  const linked =
    scoped &&
    parent?.unit?.key === unit.key &&
    parent.id === unit.parentId &&
    parent.sourceCheckpoint?.sha === unit.sha &&
    check?.postBuild?.buildRunId === parent.id &&
    check.postBuild.checkpoint?.sha === unit.sha;
  const correction =
    linked && parent.unit.index === unit.index && parent.unit.repair === unit.repair && failedStep(history);
  const advanced =
    linked &&
    check.status === 'succeeded' &&
    check.report?.passed &&
    check.unitProgress?.sha === unit.sha &&
    !check.unitProgress.final &&
    check.unitProgress.passed?.length === unit.index &&
    parent.unit.index + 1 + (check.unitProgress.evidence?.length ?? 0) === unit.index;
  // A confirmed repair can use unspent implementation funds once. Charge
  // all earlier attempts and keep full later turns and review ring-fenced.
  const production = correction?.evidence?.production;
  const free = Math.max(0, Math.min(room, remaining - reviewReserve - later * minimumTurn));
  const correctionCap = production
    ? Math.max(baseCap, correctionSpent + Math.min(free, Math.floor((cap - reviewReserve) * 0.6)))
    : baseCap;
  let amount = original;
  let stalled = false;
  if (correction?.evidence?.conflict) {
    // Local comparisons consume no subscription turns. A completed
    // comparison is tied to one checkout and never renews worker funds.
    amount = Math.min(room, minimumTurn);
  } else if (correction) {
    // Borrow at most half of each future reservation, never review funds.
    // Reserve a third turn only for a later assertion subject to replay.
    amount =
      corrections.length >= 3
        ? 0
        : Math.min(
            room,
            correctionCap - correctionSpent,
            production ? free : correction.evidence.assertion?.mode === 'advance' ? 3 * minimumTurn : 2 * minimumTurn,
            Math.max(0, remaining - reviewReserve - (later * minimumTurn) / 2)
          );
  } else if (scoped && unit.repair && unit.reviewTargets?.sha === unit.sha && unit.reviewTargets?.reviewId) {
    const target = unit.reviewTargets;
    const review = history.find(r => r.id === target.reviewId);
    const fresh =
      review?.type === 'review' &&
      review.status === 'succeeded' &&
      review.allowEdits === false &&
      review.review?.verdict === 'changes_requested' &&
      !review.verificationRoute &&
      review.reviewOf?.checkpoint?.sha === unit.sha &&
      review.reviewOf?.checkpoint?.runId === unit.parentId &&
      !attempts.some(r => r.unit.reviewTargets?.reviewId === target.reviewId);
    // Allow a new checked revision to address distinct findings while
    // protecting re-review and the remaining ticket and mission balances.
    if (fresh) amount = Math.min(room, Math.max(stepCap, Math.floor(room * 0.75)));
    else {
      amount = 0;
      stalled = true;
    }
  } else if (advanced && original < minimumTurn && !spent) {
    // A previous loan must not leave the next verified step permanently
    // blocked by the same reservation. Divide what remains across open steps.
    amount = Math.min(room, stepCap, Math.max(minimumTurn, Math.floor(room / (later + 1))));
  } else if (linked && check.status === 'failed' && parent.unitBudget?.failure && !correction) {
    stalled = true;
    amount = 0;
  }
  const minimum =
    correction && !production && correction.evidence.assertion?.mode !== 'alternative'
      ? correctionMinimum
      : minimumTurn;
  const allowance = amount >= minimum ? amount : 0;
  return {
    remaining,
    reviewReserve,
    stepSpent: spent,
    stalled,
    original,
    allowance,
    minimum,
    borrowed: Math.max(0, allowance - Math.max(0, remaining - reviewReserve - later * minimumTurn)),
    ...(correction
      ? {
          failure: correction.evidence,
          checkId: check.id,
          correctionSpent,
          correctionCap,
          attempt: corrections.length + 1,
          ...(correction.evidence.conflict ? { localComparison: true } : {})
        }
      : {})
  };
}

export function unitAllowance(mission, runs, ticketId, unit, available) {
  return unitAllocation(mission, runs, ticketId, unit, available)?.allowance ?? available;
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

// A fresh review tied to a checked step has its own one-shot envelope and
// fixed independent review reserve. Do not first subtract the price of an
// earlier full review from that same balance. unitAllocation verifies the
// checkpoint, the review identity, prior attempts and the remaining room.
export function dispatchAllocation(mission, runs, ticket, phaseId, type, { building, incremental, unit }) {
  const allocation = recoveryAllocation(mission, runs, ticket, phaseId, type, incremental);
  const reviewRepair =
    building &&
    unit?.repair &&
    unit.reviewTargets?.reviewId &&
    unit.reviewTargets.sha === unit.sha &&
    mission.offlineRecovery &&
    mission.limits.localWorkers &&
    mission.limits.subscriptionOnly &&
    mission.ticketIds.length === 1;
  const available =
    allocation?.allowance ??
    (reviewRepair
      ? workerAllowance(mission, runs, ticket.id)
      : turnAllowance(mission, runs, ticket.id, building, !!incremental));
  const unitBudget = unitAllocation(mission, runs, ticket.id, unit, available);
  return { allocation, unitBudget, allowance: unitBudget?.allowance ?? available };
}

// Subscription usage is reported at turn end. Use the actual price in tokens
// of the previous turn before dispatching another pass at the same work.
/** @param {{ building?: boolean, unit?: { reviewTargets?: object } }} options */
export function retryBudgetHold(mission, runs, ticket, phaseId, type, options = {}) {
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
  const building =
    options.building ??
    (type === 'execute' &&
      !/^(?:automated |local )?(?:verify|verification|tests?|testing|qa)$/i.test(
        ticket.phases?.find(p => p.id === phaseId)?.name?.trim() ?? ''
      ));
  const {
    allocation,
    unitBudget,
    allowance: available
  } = dispatchAllocation(mission, runs, ticket, phaseId, type, { building, incremental, unit: options.unit });
  if (unitBudget?.stalled) return correctionHold;
  if (unitBudget && !available) return unitBudgetHold;
  if (available === 0)
    return 'Insufficient worker allowance for another turn with verification headroom. Local checks remain available.';
  if (incremental || (unitBudget && options.unit?.reviewTargets)) return '';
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
  if (
    type === 'review' &&
    mission.offlineRecovery &&
    mission.limits.localWorkers &&
    mission.limits.subscriptionOnly &&
    mission.ticketIds.length === 1
  ) {
    const pending = ticket.phases?.find(p => p.id === phaseId)?.reviewPending;
    const point = pending?.checkpoint;
    const edit = runs.findLast(r => r.ticketId === ticket.id && r.type === 'execute' && r.phaseId === phaseId);
    const check = runs.findLast(r => r.ticketId === ticket.id && r.type === 'verification' && r.phaseId === phaseId);
    if (
      point?.sha &&
      previous.review?.verdict === 'changes_requested' &&
      edit?.unit?.reviewTargets?.reviewId === previous.id &&
      edit.revision === ticket.revision &&
      edit.unit.reviewTargets.sha !== point.sha &&
      point.runId === edit.id &&
      edit.sourceCheckpoint?.changed &&
      edit.sourceCheckpoint.sha === point.sha &&
      pending.checksRunId === check?.id &&
      check?.revision === ticket.revision &&
      check.status === 'succeeded' &&
      check.report?.passed &&
      check.postBuild?.buildRunId === edit.id &&
      check.postBuild?.checkpoint?.sha === point.sha
    )
      return '';
  }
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
