import { journeyTarget } from './goal-journey.mjs';
import {
  comparison,
  comparableGrowth,
  unchangedComparison,
  secondaryChecks,
  recordTrial,
  recentTrials
} from './goal-trials.mjs';

// The only input to product planning from a site is a small, fixed set of
// counters. Neither storage keys nor user-provided strings enter this context.
const day = 86400000;
function bucket(value) {
  if (!value) return null;
  const { attempts, succeeded, conflicts, days } = value;
  if (
    ![attempts, succeeded, conflicts, days].every(n => Number.isSafeInteger(n) && n >= 0) ||
    succeeded + conflicts > attempts ||
    (!days && attempts > 0) ||
    days > 7 ||
    days > attempts
  )
    return null;
  return { attempts, succeeded, conflicts, days };
}

export function productSignal(site) {
  const raw = site?.outcome;
  if (site?.status !== 'healthy' || raw?.metric !== 'saveSuccess') return null;
  const current = bucket(raw.current),
    previous = bucket(raw.previous);
  if (!current) return null;
  const diff =
    previous?.attempts >= 5 && current.attempts >= 5
      ? (100 * (current.succeeded * previous.attempts - previous.succeeded * current.attempts)) /
        (previous.attempts * current.attempts)
      : null;
  return {
    metric: 'saveSuccess',
    current,
    previous,
    changePp: diff === null ? null : Math.round(diff),
    signal: diff === null ? 'insufficient' : diff <= -10 ? 'declined' : diff >= 10 ? 'improved' : 'stable'
  };
}

// Weak signals cannot drive targeted work. One focused change at a time
// leaves a comparison window before another autonomous feature ships.
export function targetFor(signal, last, now) {
  const b = signal?.current;
  return b &&
    b.attempts >= 5 &&
    b.conflicts >= 2 &&
    b.conflicts * 5 >= b.attempts &&
    (!last || now - Date.parse(last) >= 7 * day)
    ? 'saveSuccess'
    : null;
}

// A trial launched on two weak weeks needs time to distinguish an early
// reading from a durable change. Never extend the deadline on a restart.
export function protectedUntil(measurement, delivery, now) {
  if (!measurement?.protectedTrial || measurement.delivery !== delivery) return null;
  const end = Date.parse(measurement.at) + 7 * day;
  return end > now ? end : null;
}

// Production comparisons can reverse after the observation window closes.
// Only a mature miss that is still present can drive a replacement. A
// matching target alone would let a weak but improving rate bypass this.
export function revisitTrial(measurement, delivery, policy, site, saves, journey) {
  if (
    !measurement?.protectedTrial ||
    measurement.delivery !== delivery ||
    !['declined', 'stable'].includes(measurement.status) ||
    !policy.some(p => p.metric === measurement.metric && p.action === 'rethink')
  )
    return null;
  const { metric, baseline } = measurement;
  const fresh = comparison(metric, baseline, site, saves, journey);
  const eligible =
    measurement.reliable === true &&
    fresh?.reliable === true &&
    fresh.status !== 'improved' &&
    (unchangedComparison(measurement, fresh) || comparableGrowth(measurement, fresh));
  return { metric, eligible };
}

// A second release with no observed gain on the same target pauses that
// target. Other workflows, owner requests and repairs remain eligible.
export function productFocus(saves, journey, last, now, policy, guardrail = null, declines = [], revisit = null) {
  const available = metric =>
    !policy.some(p => p.metric === metric && p.action === 'cooldown') &&
    (metric !== revisit?.metric || revisit.eligible || declines.some(s => s.metric === metric));
  const saving = available('saveSuccess') && targetFor(saves, last, now);
  // A sustained or collateral regression can outrank the usual target only
  // when the same live workflow independently qualifies for a change.
  for (const candidate of [...declines.map(s => s.metric), guardrail, revisit?.metric]) {
    if (!candidate || !available(candidate)) continue;
    if (candidate === saving || journeyTarget(journey, last, now, metric => metric === candidate)) return candidate;
  }
  return saving || journeyTarget(journey, last, now, available);
}

export function activePolicy(state, now) {
  return (state.productPolicy ?? []).filter(p => Date.parse(p.until) > now);
}

// Revisit an early comparison as the release sees more use. These are
// overlapping windows. Never sum them or treat repeated polls as new trials.
// A changed baseline or shrinking sample cannot rewrite the early result.
export function reviewProduct({ measurement, history, policy, trials = [], saves, journey, site, delivery, at }) {
  const now = Date.parse(at);
  trials = recentTrials(trials, now);
  const prior = { measurement, history, policy, trials };
  if (!measurement || measurement.status === 'inconclusive') return prior;
  const metric = measurement.metric ?? 'saveSuccess';
  const age = now - Date.parse(measurement.at);
  if (!Number.isFinite(age) || age < 0 || Date.parse(measurement.observedAt) > now) return prior;
  const windowOpen = delivery === measurement.delivery && age < 7 * day;
  const current = windowOpen ? comparison(metric, measurement.baseline, site, saves, journey) : undefined;
  const first = measurement.status === 'measuring';
  if (!current && (!first || windowOpen)) return prior;
  const growth = first || (measurement.observedAt && comparableGrowth(measurement, current));
  if (!growth && (!measurement.observedAt || !unchangedComparison(measurement, current))) return prior;
  const checks = current ? secondaryChecks({ ...measurement, metric }, site, saves, journey) : undefined;
  if (!growth && checks === measurement.checks) return prior;
  const updated = {
    ...measurement,
    metric,
    ...(current ?? { status: 'inconclusive', changePp: null }),
    checks,
    observedAt: growth ? at : measurement.observedAt
  };
  if (growth) {
    const replace = !first && measurement.observedAt.slice(0, 10) === at.slice(0, 10);
    const entry = { ...outcomeView(updated), at, initial: first || (replace && history.at(-1)?.initial === true) };
    history = [...(replace ? history.slice(0, -1) : history), entry].slice(-14);
  }
  const trial = recordTrial(trials, updated);
  const next = current ? policy.filter(p => p.metric !== metric) : policy;
  if (trial.action) {
    next.push({
      metric,
      action: trial.action,
      until: new Date(Date.parse(measurement.at) + 28 * day).toISOString()
    });
  }
  return { measurement: updated, history, policy: next, trials: trial.trials };
}

export function outcomeView(measurement) {
  if (!measurement) return null;
  const { title, status, changePp } = measurement;
  return { title, status, changePp, metric: measurement.metric ?? 'saveSuccess' };
}

export function renewalAt(s) {
  if (!s.continuous || !s.roadmap || !s.roadmapAt) return null;
  const delay = Math.min(7, 2 ** Math.max(0, (s.dryCycles ?? 0) - 1));
  const t = Date.parse(s.roadmapAt) + day * delay;
  return Number.isFinite(t) && t <= 8640000000000000 ? new Date(t).toISOString() : null;
}
