// Treat site measurements as untrusted. Only the fixed counters below may
// reach planning. A page is counted once per feature, never once per user.
export const featureKeys = ['create', 'edit', 'search', 'filter', 'refresh', 'inspect'];
export const journeyKeys = ['attempts', 'succeeded', 'cancelled', 'friction', 'views'];
export const dailyLimit = 4096;

function sample(raw) {
  if (!raw?.features) return null;
  const { attempts, succeeded, cancelled, friction, views, days } = raw;
  const features = Object.fromEntries(featureKeys.map(key => [key, raw.features[key]]));
  if (
    ![attempts, succeeded, cancelled, friction, views, days, ...Object.values(features)].every(
      n => Number.isSafeInteger(n) && n >= 0 && n <= dailyLimit * days
    ) ||
    days > 7 ||
    days > views + attempts ||
    succeeded + cancelled > attempts ||
    friction > attempts ||
    Object.values(features).some(n => n > views) ||
    Object.values(features).reduce((a, b) => a + b, 0) < views ||
    Object.values(features).reduce((a, b) => a + b, attempts) > dailyLimit * days
  )
    return null;
  return { attempts, succeeded, cancelled, friction, views, days, features };
}

export function journeySignal(site) {
  if (site?.status !== 'healthy' || site.journey?.metric !== 'workflowCompletion') return null;
  const current = sample(site.journey.current);
  if (!current) return null;
  const previous = sample(site.journey.previous);
  const diff =
    previous?.attempts >= 5 && current.attempts >= 5
      ? (100 * (current.succeeded * previous.attempts - previous.succeeded * current.attempts)) /
        (previous.attempts * current.attempts)
      : null;
  return {
    metric: 'workflowCompletion',
    current,
    previous,
    changePp: diff === null ? null : Math.round(diff),
    signal: diff === null ? 'insufficient' : diff <= -10 ? 'declined' : diff >= 10 ? 'improved' : 'stable'
  };
}

// A closed editor is a UI signal, not proof of persistence. A cancellation
// without an error or retry isn't on its own a reason to change a product.
export function journeyTarget(signal, last, now) {
  const b = signal?.current;
  return signal?.metric === 'workflowCompletion' &&
    b?.attempts >= 5 &&
    b.features?.create + b.features?.edit > 0 &&
    b.friction >= 2 &&
    b.friction * 5 >= b.attempts &&
    (!last || now - Date.parse(last) >= 7 * 86400000)
    ? 'workflowCompletion'
    : null;
}
