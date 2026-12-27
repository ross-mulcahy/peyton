import { journeyMetric, journeyTarget } from './goal-journey.mjs';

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

// A second release with no observed gain on the same target pauses that
// target. Other workflows, owner requests and repairs remain eligible.
export function productFocus(saves, journey, last, now, policy) {
  const available = metric => !policy.some(p => p.metric === metric && p.action === 'cooldown');
  return (available('saveSuccess') && targetFor(saves, last, now)) || journeyTarget(journey, last, now, available);
}

export function activePolicy(state, now) {
  return (state.productPolicy ?? []).filter(p => Date.parse(p.until) > now);
}

// Revisit an early comparison as the release sees more use. These are
// overlapping windows. Never sum them or treat repeated polls as new trials.
// A changed baseline or shrinking sample cannot rewrite the early result.
export function reviewProduct({ measurement, history, policy, saves, journey, site, delivery, at }) {
  const prior = { measurement, history, policy };
  if (!measurement || measurement.status === 'inconclusive') return prior;
  const metric = measurement.metric ?? 'saveSuccess';
  const save = metric === 'saveSuccess';
  const signal = save ? saves : journeyMetric(journey, metric);
  const counters = save ? saves : journey;
  const count = sample => (metric === 'lookupRecovery' ? sample?.funnel?.lookups : sample?.attempts);
  const now = Date.parse(at),
    age = now - Date.parse(measurement.at);
  const same = delivery === measurement.delivery;
  const comparable =
    same &&
    age >= 0 &&
    age < 7 * day &&
    signal &&
    signal.signal !== 'insufficient' &&
    (save ? site?.outcome : site?.journey)?.previousHash === measurement.baseline;
  const first = measurement.status === 'measuring';
  if (!comparable && (!first || (same && age < 7 * day))) return prior;
  const attempts = count(counters?.current);
  const baseline = count(counters?.previous);
  if (
    !first &&
    (!measurement.observedAt ||
      attempts <= measurement.attempts ||
      baseline !== measurement.baselineAttempts ||
      measurement.baselineSuccess !== successes(counters.previous))
  )
    return prior;
  function successes(sample) {
    if (metric !== 'lookupRecovery') return sample.succeeded;
    const { lookups, empty, recovered } = sample.funnel;
    return lookups - empty + recovered;
  }
  const status = comparable ? signal.signal : 'inconclusive';
  const changePp = comparable ? signal.changePp : null;
  const updated = {
    ...measurement,
    metric,
    status,
    changePp,
    observedAt: at,
    ...(comparable ? { attempts, baselineAttempts: baseline, baselineSuccess: successes(counters.previous) } : {})
  };
  const replace = !first && measurement.observedAt.slice(0, 10) === at.slice(0, 10);
  const entry = { ...outcomeView(updated), at, initial: first || (replace && history.at(-1)?.initial === true) };
  const observations = [...(replace ? history.slice(0, -1) : history), entry].slice(-14);
  const next = comparable ? policy.filter(p => p.metric !== metric) : policy;
  if (status === 'declined' || status === 'stable') {
    // Capture whether this build was an alternative at launch. Another
    // observation of one release can never trigger a second strike.
    next.push({
      metric,
      action: measurement.alternative ? 'cooldown' : 'rethink',
      until: new Date(Date.parse(measurement.at) + 28 * day).toISOString()
    });
  }
  return { measurement: updated, history: observations, policy: next };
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
