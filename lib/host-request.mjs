// Workers select from a closed set. Only the host resolves the executable,
// working copy, credentials, signing grant and test plan.
const operations = ['project_checks', 'native_smoke', 'signed_native', 'desktop_trace'];
export const requestSchema = {
  anyOf: [
    { type: 'null' },
    {
      type: 'object',
      additionalProperties: false,
      required: ['operation', 'build', 'assertions', 'effects'],
      properties: {
        operation: { type: 'string', enum: operations },
        build: { anyOf: [{ type: 'null' }, { type: 'string', pattern: '^[0-9]{1,10}$' }] },
        assertions: { type: 'array', maxItems: 20, items: { type: 'string', minLength: 1, maxLength: 120 } },
        effects: { type: 'string', enum: ['isolated_outputs'] }
      }
    }
  ]
};
export function validRequest(r) {
  return (
    r != null &&
    typeof r === 'object' &&
    !Array.isArray(r) &&
    Object.keys(r).length === 4 &&
    operations.includes(r.operation) &&
    r.effects === 'isolated_outputs' &&
    (r.build === null ||
      (r.operation !== 'project_checks' && typeof r.build === 'string' && /^\d{1,10}$/.test(r.build))) &&
    Array.isArray(r.assertions) &&
    r.assertions.length <= 20 &&
    r.assertions.every(a => typeof a === 'string' && a.length <= 120 && !!a.trim() && !/[\r\n\0]/.test(a))
  );
}
export function hostRequest(blocker) {
  const request = blocker?.request;
  if (request == null) return;
  const valid = validRequest(request);
  return {
    unsupported: !valid,
    operation: valid ? request.operation : 'unsupported',
    assertions: valid ? request.assertions : [],
    builds: valid && request.build ? [request.build] : [],
    signed: request.operation === 'signed_native',
    desktop: request.operation === 'desktop_trace',
    recording: false,
    comparison: false,
    files: [],
    historical: null,
    referenceBuild: null
  };
}
export function hostCapabilities(profile) {
  if (!profile?.enabled || !profile.sources?.length) return [];
  return [
    ...(profile.commands?.length ? ['project_checks'] : []),
    ...(profile.native ? ['native_smoke', 'signed_native'] : []),
    ...(profile.native?.desktop?.length ? ['desktop_trace'] : [])
  ];
}
export function requestResult(blocker, report) {
  const request = hostRequest(blocker);
  if (!request) return;
  const checks = report.checks ?? [];
  const satisfied = request.assertions.filter(name => checks.some(c => c.name === name && c.passed === true));
  return {
    operation: request.operation,
    build: request.builds[0] ?? null,
    effects: 'isolated_outputs',
    authority: 'project_profile',
    sourceRunId: blocker.runId,
    satisfied,
    missing: request.assertions.filter(name => !satisfied.includes(name)),
    state: report.passed && satisfied.length === request.assertions.length ? 'passed' : 'incomplete'
  };
}
