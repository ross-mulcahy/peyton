const validId = id => typeof id === 'string' && id.trim().length > 0;

export function joinTests(dependencies, receipts, inherited = 0) {
  if (!Array.isArray(dependencies) || dependencies.length !== 2 || !Array.isArray(receipts)) return null;
  if (!Number.isSafeInteger(inherited) || inherited < 0) return null;
  const [a, b] = dependencies;
  if (!validId(a) || !validId(b) || a === b) return null;
  function verified(id) {
    const matches = receipts.filter(row => row?.id === id);
    const [row] = matches;
    if (matches.length !== 1 || row.passed !== true || !Number.isSafeInteger(row.tests) || row.tests < 1) return null;
    return row;
  }
  const left = verified(a), right = verified(b);
  if (!left || !right || left.parent !== right.parent) return null;
  const parent = left.parent;
  if (parent !== null && (!validId(parent) || dependencies.includes(parent))) return null;
  const base = parent === null ? inherited : verified(parent)?.tests;
  if (base === undefined || left.tests <= base || right.tests <= base) return null;
  const minimumTests = left.tests + (right.tests - base);
  return Number.isSafeInteger(minimumTests) ? { dependencies: [a, b], minimumTests } : null;
}
