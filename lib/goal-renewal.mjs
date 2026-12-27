// The only input to product planning from a site is a small, fixed set of
// counters. Neither storage keys nor user-provided strings enter this context.
const day = 86400000;
function bucket(value) {
  if (!value) return null;
  const { attempts, succeeded, conflicts, days } = value;
  if (
    ![attempts, succeeded, conflicts, days].every(n => Number.isSafeInteger(n) && n >= 0) ||
    succeeded + conflicts > attempts ||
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

export function assessProduct(measurement, signal, site, delivery, now) {
  if (!measurement || measurement.status !== 'measuring') return measurement ?? null;
  const comparable =
    signal &&
    signal.signal !== 'insufficient' &&
    (measurement.metric && measurement.metric !== 'saveSuccess' ? site?.journey : site?.outcome)?.previousHash ===
      measurement.baseline &&
    delivery === measurement.delivery;
  if (comparable) return { ...measurement, status: signal.signal, changePp: signal.changePp };
  if (delivery !== measurement.delivery || now - Date.parse(measurement.at) >= 7 * day)
    return { ...measurement, status: 'inconclusive' };
  return measurement;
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
