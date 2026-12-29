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
// Only redirect explicit requests to perform technical chores. Never infer
// consent, answer a product question or discard a mixed authorization request.
function internalTask(question) {
  if (
    typeof question !== 'string' ||
    question.length > 600 ||
    /\b(?:approve|allow|access|permission|consent|budget|spend|purchase|delete|deploy|publish|production|real|account|credential|password|token|key|which|prefer|instead|or|and|should)\b/i.test(
      question
    )
  )
    return false;
  return /^(?:(?:can|could|would|will) you (?:please )?|please )?(?:run (?:the )?(?:unit tests?|integration tests?|test suite|automated checks?|npm test|npm run (?:test|build|lint)|pytest)|(?:install|reinstall) (?:the )?(?:build |test |project )?dependencies|(?:set up|create|configure) (?:the |a )?(?:test fixtures?|mock server|mock data)|(?:fix|debug) (?:the )?(?:failing tests?|build errors?|compile errors?))(?: (?:locally|for me|in the project))?[?.!]*$/i.test(
    question.trim()
  );
}
const hostTestRequest = Symbol('host-test-request');
export function askedForTests(result) {
  return (
    result?.[hostTestRequest] === true &&
    result.outcome === 'blocked' &&
    !result.permissionRequest &&
    !result.questions.length
  );
}
export function normalizeExecutionBlocker(value) {
  if (
    ['completed', 'needs_input'].includes(value?.outcome) &&
    Array.isArray(value.questions) &&
    value.questions.length <= 30 &&
    value.blocker == null &&
    !value.permissionRequest
  ) {
    const tasks = value.questions.filter(internalTask);
    if (tasks.length) {
      const questions = value.questions.filter(q => !internalTask(q));
      if (questions.length) return { ...value, outcome: 'needs_input', questions, internalTasks: tasks };
      return {
        ...value,
        outcome: 'blocked',
        questions: [],
        internalTasks: tasks,
        ...(tasks.every(q => /\brun (?:the )?(?:test suite|automated checks?|unit tests?)\b/i.test(q))
          ? { [hostTestRequest]: true }
          : {}),
        blocker: {
          owner: 'peyton',
          kind: 'capability_unavailable',
          reason: 'The technical checks are still outstanding. Peyton owns this work.',
          nextAction: 'Verify the project in an isolated copy before continuing.'
        }
      };
    }
  }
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
