import { validRequest } from './host-request.mjs';
// A blocked phase is neither failed work nor a request for a human answer.
export function validExecutionBlocker(blocker) {
  return (
    blocker &&
    typeof blocker === 'object' &&
    !Array.isArray(blocker) &&
    blocker.owner === 'peyton' &&
    (blocker.request == null || (blocker.kind === 'capability_unavailable' && validRequest(blocker.request))) &&
    ['capability_unavailable', 'external_dependency', 'missing_request'].includes(blocker.kind) &&
    ['reason', 'nextAction'].every(
      k => typeof blocker[k] === 'string' && blocker[k].trim() && blocker[k].length <= 4000
    )
  );
}
export function normalizeExecutionBlocker(value) {
  if (
    value?.outcome !== 'needs_input' ||
    !Array.isArray(value.questions) ||
    value.questions.length ||
    value.permissionRequest ||
    value.blocker != null
  )
    return value;
  return {
    ...value,
    outcome: 'blocked',
    blocker: {
      kind: 'missing_request',
      owner: 'peyton',
      reason: value.summary?.slice(0, 4000),
      nextAction:
        'Peyton must resolve the reported blocker or provide a specific actionable question before this phase can continue. Repeating the same checks does not complete the missing verification.'
    }
  };
}

// A Peyton-owned blocker that Peyton's own isolated check run can clear: a missing capability, or a worker
// saying Peyton must run the native smoke or its checks on the current build (Gmail run: "Peyton must run
// native smoke on build N+1"). Each source fingerprint gets one recovery attempt (capabilityRecoveryKey).
export const peytonRunsIt = blocker =>
  blocker?.owner === 'peyton' &&
  (blocker.kind === 'capability_unavailable' ||
    (['missing_request', 'external_dependency'].includes(blocker.kind) &&
      /\b(?:native(?: smoke| run| check)?|smoke(?: test)?|app-owned|peyton(?:'s)? (?:own )?(?:checks?|run|verification))\b/i.test(
        `${blocker.reason ?? ''} ${blocker.nextAction ?? ''}`
      )));
