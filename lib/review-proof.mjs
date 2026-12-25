import { stepCriteria } from './build-steps.mjs';

// Approval must account for the original criteria even if the reviewer omitted one.
// Grouped implementation and application flow checks have additional, pinned IDs.
export function expectedCriteria(ticket, profile, steps, flow) {
  const ids = steps?.length ? steps : stepCriteria(ticket, profile).map((_, i) => 'AC' + (i + 1));
  return [...(ids.length ? ids : ['AC1']), ...(flow ? ['FLOW1'] : [])];
}

export function completeCriteria(criteria, ids) {
  if (!Array.isArray(criteria) || !criteria.length) return false;
  const keys = new Set(criteria.map(c => c?.id));
  return (
    keys.size === criteria.length &&
    criteria.every(c => c?.id?.trim() && c.status === 'met' && c.evidence?.trim()) &&
    (!ids || (ids.length === keys.size && ids.every(id => keys.has(id))))
  );
}

// A compiler exit code alone is not evidence that the program's behaviour worked.
export function observedChecks(report) {
  const checks = report?.checks;
  return (
    report?.passed === true &&
    Array.isArray(checks) &&
    checks.every(c => c?.passed === true) &&
    checks.some(c =>
      c.kind === 'test'
        ? c.tests?.status === 'observed' && c.tests.count !== 0
        : ['native-smoke', 'browser-ui', 'desktop-interactions', 'independent-qa'].includes(c.kind)
    )
  );
}
