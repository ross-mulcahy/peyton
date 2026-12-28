const strategies = ['view', 'sharedError', 'validation', 'sharedGuard', 'sharedHelper'];
const size = n => Number.isSafeInteger(n) && n > 0;

export function portableBaseline(value) {
  if (value === undefined) return;
  const invalid = () => {
    throw Error('Invalid architectural baseline.');
  };
  if (
    !size(value?.statements) ||
    typeof value.at !== 'string' ||
    !Number.isFinite(Date.parse(value.at)) ||
    new Date(value.at).toISOString() !== value.at
  )
    invalid();
  const baseline = { at: value.at, statements: value.statements };
  if (value.sizes === undefined) return baseline;
  if (!value.sizes || typeof value.sizes !== 'object' || Array.isArray(value.sizes)) invalid();
  const sizes = {};
  for (const key of strategies)
    if (Object.hasOwn(value.sizes, key)) {
      if (!size(value.sizes[key])) invalid();
      sizes[key] = value.sizes[key];
    }
  if (!Object.keys(sizes).length) invalid();
  return { ...baseline, sizes };
}

// The cooldown applies across strategies. Compare growth only against
// the relevant boundary. Older receipts measure the view module alone.
const sizesFor = baseline => baseline?.sizes ?? (baseline ? { view: baseline.statements } : {});
export function extractionBaseline(prior, proof, at) {
  const sizes = { ...sizesFor(prior), [proof.kind ?? 'view']: proof.after };
  return portableBaseline({ at, statements: proof.after, sizes });
}
export function eligibleExtraction(prior, plan, now) {
  if (!prior) return true;
  const previous = sizesFor(prior)[plan.kind ?? 'view'];
  return now - Date.parse(prior.at) >= 7 * 86400000 && (!previous || plan.before >= previous * 1.25);
}
