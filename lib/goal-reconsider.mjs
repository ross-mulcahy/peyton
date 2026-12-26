import { changedFiles } from './autonomy.mjs';
import { fail } from './store.mjs';

// A response to review may establish that the existing test already exercises
// the disputed case. Only the reviewer can resolve it. Keep the receipt on
// the last real edit and never pass the worker's explanation to the reviewer.
export function reconsiderGoal(ticket, phase, run, checks, history) {
  if (!ticket?.goalRunId || !phase?.reviewFailures || !run.allowEdits || run.type !== 'execute') return;
  const same = item =>
    item?.projectId === ticket.projectId &&
    item.ticketId === ticket.id &&
    item.revision === ticket.revision &&
    item.phaseId === phase.id &&
    item.missionId === run.missionId;
  const rejection = history.findLast(item => item.type === 'review');
  const edit = history.findLast(item => item.type === 'execute' && changedFiles(item));
  const receipt = rejection?.reviewOf;
  const tree = checks?.report?.tree;
  if (
    !run.missionId ||
    !same(run) ||
    !same(rejection) ||
    !same(edit) ||
    !same(checks) ||
    rejection.status !== 'succeeded' ||
    rejection.review?.verdict !== 'changes_requested' ||
    rejection.verificationRoute ||
    !receipt ||
    receipt.workingCopy ||
    receipt.truncated ||
    receipt.checksRunId !== checks.id ||
    !receipt.buildRunIds?.includes(edit.id) ||
    edit.status !== 'succeeded' ||
    !edit.claimCheck?.passed ||
    checks.postBuild?.buildRunId !== edit.id ||
    checks.status !== 'succeeded' ||
    !checks.report?.passed ||
    !tree ||
    tree !== edit.goalChange?.after ||
    tree !== run.goalChange?.before ||
    tree !== run.goalChange?.after ||
    run.goalChange.paths?.length !== 0 ||
    !checks.result?.summary
  ) {
    throw fail('Cannot reconsider this goal without current checks on the exact rejected change.', 409);
  }
  return { checksRunId: checks.id, checks: checks.result.summary, reconsidering: rejection.id };
}

export function goalTestEvidence(project, report) {
  const tests = report.checks[0]?.tests;
  if (tests?.status !== 'observed' || !Number.isSafeInteger(tests.count) || tests.count < 1) return '';
  const prior = project.inheritedTests;
  return (
    (project.previousProjectId && Number.isSafeInteger(prior) && prior > 0
      ? 'Previous delivered build passed ' + prior + (prior === 1 ? ' test. ' : ' tests. ')
      : '') +
    'Current ticket passed ' +
    tests.count +
    (tests.count === 1 ? ' test. ' : ' tests. ')
  );
}
