import { createHash } from 'node:crypto';
import { journeyMetric } from './goal-journey.mjs';

// A trial is one verified targeted delivery. The most recent comparable
// sample replaces the old one. Never sum rolling windows or infer causality.
const day = 86400000;
const metrics = ['saveSuccess', 'workflowCompletion', 'lookupRecovery'];

export const canonicalProposal = text =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

// Retain only a local digest for matching, never raw acceptance text.
export function trialCriteria(text) {
  if (typeof text !== 'string') return null;
  const key = canonicalProposal(text);
  return key ? createHash('sha256').update(key).digest('hex') : null;
}

function sample(metric, bucket) {
  if (metric === 'lookupRecovery') {
    const { lookups, empty, recovered } = bucket.funnel;
    return { count: lookups, success: lookups - empty + recovered };
  }
  return { count: bucket.attempts, success: bucket.succeeded };
}

export function comparison(metric, baseline, site, saves, journey) {
  const save = metric === 'saveSuccess';
  const signal = save ? saves : journeyMetric(journey, metric);
  const counters = save ? saves : journey;
  if (
    !signal ||
    signal.signal === 'insufficient' ||
    !baseline ||
    (save ? site?.outcome : site?.journey)?.previousHash !== baseline
  )
    return;
  const before = sample(metric, counters.previous);
  const after = sample(metric, counters.current);
  return {
    status: signal.signal,
    changePp: signal.changePp,
    attempts: after.count,
    successes: after.success,
    baselineAttempts: before.count,
    baselineSuccess: before.success,
    days: counters.current.days,
    baselineDays: counters.previous.days,
    // These are minimum volume and spread checks, not a significance test.
    reliable: Math.min(before.count, after.count) >= 20 && Math.min(counters.current.days, counters.previous.days) >= 2
  };
}

function sameBaseline(previous, next) {
  return (
    previous.baselineAttempts === next.baselineAttempts &&
    previous.baselineSuccess === next.baselineSuccess &&
    (previous.baselineDays === undefined || previous.baselineDays === next.baselineDays)
  );
}

export function unchangedComparison(previous, next) {
  return (
    sameBaseline(previous, next) &&
    previous.attempts === next.attempts &&
    previous.successes === next.successes &&
    previous.days === next.days
  );
}

export function comparableGrowth(previous, next) {
  return (
    sameBaseline(previous, next) &&
    next.attempts > previous.attempts &&
    (previous.days === undefined || previous.days <= next.days) &&
    (previous.successes === undefined ||
      (next.successes >= previous.successes &&
        next.successes - previous.successes <= next.attempts - previous.attempts))
  );
}

// A separate workflow may get worse even when the target improves. Pin
// both comparisons to the same predecessor. Losing a sample or rotating a
// baseline cannot erase a previously observed decline.
export function secondaryChecks(measurement, site, saves, journey) {
  let checks = measurement.checks;
  for (const metric of metrics) {
    if (metric === measurement.metric) continue;
    const next = comparison(metric, measurement.baseline, site, saves, journey);
    if (!next) continue;
    const previous = checks?.[metric];
    if (previous && !comparableGrowth(previous, next)) continue;
    checks = { ...checks, [metric]: next };
  }
  return checks;
}

// Only a decline still visible on the pinned live release may change
// priority. Recheck after a planning turn and again before reservation.
export function guardrailFor(trial, measurement, site, saves, journey) {
  const metric = trial?.guardrail;
  const previous = measurement?.checks?.[metric];
  if (!metric || !previous || trial.delivery !== site?.hash || measurement.delivery !== trial.delivery) return null;
  const current = comparison(metric, measurement.baseline, site, saves, journey);
  return current?.reliable &&
    current.status === 'declined' &&
    (unchangedComparison(previous, current) || comparableGrowth(previous, current))
    ? metric
    : null;
}

export function recentTrials(trials, now) {
  return (trials ?? [])
    .filter(trial => {
      const age = now - Date.parse(trial.at);
      return age >= 0 && age < 90 * day;
    })
    .slice(-12);
}

// Only the local state needs a delivery identity. The UI shows the title
// and sample sizes, and the planner receives just fixed labels and deltas.
export function trialSummary({ metric, status, changePp, reliable, reversal, guardrail }) {
  return { metric, status, changePp, reliable, reversal, guardrail };
}

export function trialView(trial) {
  const { title, attempts, baselineAttempts, at } = trial;
  return { title, at, attempts, baselineAttempts, ...trialSummary(trial) };
}

export function recordTrial(trials, updated) {
  const { metric, status, changePp, title, delivery, at, attempts, baselineAttempts, checks } = updated;
  const reliable = updated.reliable === true;
  const previous = trials.find(t => t.delivery === delivery);
  const past = trials.filter(t => t.delivery !== delivery);
  const direction = previous?.direction ?? (['improved', 'declined'].includes(status) ? status : null);
  const reversal =
    previous?.reversal === true ||
    (direction === 'improved' && status === 'declined') ||
    (direction === 'declined' && status === 'improved');
  const guardrail = reliable
    ? (metrics.find(m => checks?.[m]?.reliable && checks[m].status === 'declined') ?? null)
    : null;
  const trial = {
    title,
    metric,
    delivery,
    at,
    status,
    changePp,
    attempts: attempts ?? 0,
    baselineAttempts: baselineAttempts ?? 0,
    reliable,
    reversal,
    direction,
    guardrail
  };
  // Only consecutive mature disappointments on distinct releases can
  // extend the policy beyond the short-lived rethink window.
  const prior = past.findLast(t => t.metric === metric);
  const repeated = reliable && prior?.reliable && prior.action === 'rethink';
  const weak = status === 'declined' || status === 'stable' || guardrail;
  const action = weak ? (updated.alternative || repeated ? 'cooldown' : 'rethink') : null;
  const criteria = action ? trialCriteria(updated.acceptance) : null;
  return { trials: [...past, { ...trial, action, criteria }].slice(-12), action };
}
