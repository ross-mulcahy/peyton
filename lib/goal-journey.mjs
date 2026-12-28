// Treat site measurements as untrusted. Only the fixed counters below may
// reach planning. A page is counted once per feature, never once per user.
export const featureKeys = ['create', 'edit', 'search', 'filter', 'refresh', 'inspect'];
export const journeyKeys = ['attempts', 'succeeded', 'cancelled', 'friction', 'views'];
export const funnelKeys = [
  'lookups',
  'empty',
  'recovered',
  'edits',
  'completed',
  'validation',
  'corrected',
  'retries',
  'retrySuccess'
];
export const dailyLimit = 4096;

function sample(raw) {
  if (!raw?.features) return null;
  const { attempts, succeeded, cancelled, friction, views, days } = raw;
  const features = Object.fromEntries(featureKeys.map(key => [key, raw.features[key]]));
  const funnel = Object.fromEntries(funnelKeys.map(key => [key, raw.funnel === undefined ? 0 : raw.funnel?.[key]]));
  const { lookups, empty, recovered, edits, completed, validation, corrected, retries, retrySuccess } = funnel;
  const counters = [
    attempts,
    succeeded,
    cancelled,
    friction,
    views,
    ...Object.values(features),
    ...Object.values(funnel)
  ];
  if (
    !Number.isSafeInteger(days) ||
    days < 0 ||
    days > 7 ||
    !counters.every(n => Number.isSafeInteger(n) && n >= 0 && n <= dailyLimit * days)
  )
    return null;
  // Lookup-only events and editor exits are separate capped writes.
  // When a lookup led to an editor we record both outcomes in one write.
  const standalone = lookups - edits;
  const featureCount = Object.values(features).reduce((a, b) => a + b, 0);
  if (
    days > views + attempts + standalone ||
    succeeded + cancelled > attempts ||
    friction > attempts ||
    Object.values(features).some(n => n > views) ||
    featureCount < views ||
    featureCount + attempts + standalone > dailyLimit * days ||
    standalone < 0 ||
    empty > lookups ||
    recovered > empty ||
    completed > Math.min(edits, succeeded) ||
    edits - completed > attempts - succeeded ||
    corrected > validation ||
    retrySuccess > retries ||
    Math.max(corrected, retrySuccess) > succeeded ||
    Math.max(validation - corrected, retries - retrySuccess) > attempts - succeeded ||
    Math.max(corrected, retrySuccess) + Math.max(validation - corrected, retries - retrySuccess) > friction
  )
    return null;
  return {
    attempts,
    succeeded,
    cancelled,
    friction,
    views,
    days,
    features,
    ...(raw.funnel === undefined ? {} : { funnel })
  };
}

function comparison(current, previous) {
  const diff =
    previous?.attempts >= 5 && current.attempts >= 5
      ? (100 * (current.succeeded * previous.attempts - previous.succeeded * current.attempts)) /
        (previous.attempts * current.attempts)
      : null;
  return {
    changePp: diff === null ? null : Math.round(diff),
    signal: diff === null ? 'insufficient' : diff <= -10 ? 'declined' : diff >= 10 ? 'improved' : 'stable'
  };
}

export function journeySignal(site) {
  if (site?.status !== 'healthy' || site.journey?.metric !== 'workflowCompletion') return null;
  const current = sample(site.journey.current);
  if (!current) return null;
  const previous = sample(site.journey.previous);
  return { metric: 'workflowCompletion', current, previous, ...comparison(current, previous) };
}

// Compare the share of observed lookups that did not end in a sustained
// empty state. A non-empty screen alone cannot prove the desired item was found.
export function journeyMetric(journey, metric) {
  if (!journey || metric === 'workflowCompletion') return journey;
  if (metric !== 'lookupRecovery' || !journey.current?.funnel) return null;
  const lookup = f => f && { attempts: f.lookups, succeeded: f.lookups - f.empty + f.recovered };
  return { metric, ...comparison(lookup(journey.current.funnel), lookup(journey.previous?.funnel)) };
}

// A closed editor is a UI signal, not proof of persistence. A cancellation
// without an error or retry isn't on its own a reason to change a product.
export function journeyTarget(signal, last, now, available = _metric => true) {
  const b = signal?.current;
  if (signal?.metric !== 'workflowCompletion' || !b || (last && !(now - Date.parse(last) >= 7 * 86400000))) return null;
  if (
    available('workflowCompletion') &&
    b.attempts >= 5 &&
    b.features.create + b.features.edit > 0 &&
    b.friction >= 2 &&
    b.friction * 5 >= b.attempts
  )
    return 'workflowCompletion';
  const f = b.funnel;
  if (
    available('lookupRecovery') &&
    f?.lookups >= 5 &&
    b.features.search + b.features.filter > 0 &&
    f.empty - f.recovered >= 2 &&
    (f.empty - f.recovered) * 5 >= f.lookups
  )
    return 'lookupRecovery';
  return null;
}
