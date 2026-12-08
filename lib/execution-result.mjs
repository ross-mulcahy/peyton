// A blocked phase is neither failed work nor a request for a human answer.
export function validExecutionBlocker(blocker) {
  return (
    blocker &&
    typeof blocker === 'object' &&
    !Array.isArray(blocker) &&
    blocker.owner === 'peyton' &&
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
