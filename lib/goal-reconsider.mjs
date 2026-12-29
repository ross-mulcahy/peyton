import { changedFiles } from './autonomy.mjs';
import { fail } from './store.mjs';

// A response to review may establish that the existing test already exercises
// the disputed case. Only the reviewer can resolve it. Keep the receipt on
// the last real edit and never pass the worker's explanation to the reviewer.
export function reconsiderGoal(ticket, phase, run, checks, history, job = undefined) {
  const adopted = !!ticket?.objectiveId && !ticket?.goalRunId;
  if ((!ticket?.goalRunId && !adopted) || !phase?.reviewFailures || !run.allowEdits || run.type !== 'execute') return;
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
  // A second batch can find that the first change addressed both issues.
  // Only reuse the intervening verified edit on this exact queue path.
  const step = job?.goalReplans?.at(-1);
  const split =
    !adopted &&
    step?.split &&
    step.trigger === 'review' &&
    job.status === 'running' &&
    job.ticketId === ticket.id &&
    job.projectId === ticket.projectId &&
    history.at(-1)?.id === checks?.id &&
    history.at(-2)?.id === edit?.id &&
    history.at(-3)?.id === rejection?.id &&
    history.at(-4)?.id === receipt?.checksRunId &&
    history.at(-4)?.report?.tree === edit?.goalChange?.before &&
    history.at(-4)?.report?.passed === true &&
    receipt?.buildRunIds?.includes(history.at(-4)?.postBuild?.buildRunId) &&
    step.checkpoint?.checkId === checks?.id &&
    step.checkpoint?.buildId === edit?.id &&
    step.runId === rejection?.id &&
    step.revision === ticket.revision &&
    step.phaseId === phase.id &&
    job.missionId === run.missionId &&
    job.id === run.queueId &&
    job.activeRunId === run.id &&
    [rejection, edit, checks, run].every((r, i) => r?.queueId === job.id && job.runIds.at(i - 4) === r.id);
  // Adopted work has no goalChange record. The caller has already checked
  // the complete source tree against the host report using currentVerification.
  // Require the same queue, original edit, exact review and no subsequent writes.
  const unchanged = adopted
    ? job?.status === 'running' &&
      job.ticketId === ticket.id &&
      job.projectId === ticket.projectId &&
      job.activeRunId === run.id &&
      job.id === run.queueId &&
      job.missionId === run.missionId &&
      history.at(-1)?.id === rejection?.id &&
      [edit, checks, rejection, run].every(r => r?.queueId === job.id && job.runIds.includes(r.id)) &&
      !changedFiles(run) &&
      run.claimCheck?.passed === true &&
      checks?.context?.ticket?.objectiveId === ticket.objectiveId
    : tree === edit?.goalChange?.after &&
      tree === run.goalChange?.before &&
      tree === run.goalChange?.after &&
      run.goalChange?.paths?.length === 0;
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
    (!split && (receipt.checksRunId !== checks.id || !receipt.buildRunIds?.includes(edit.id))) ||
    edit.status !== 'succeeded' ||
    !edit.claimCheck?.passed ||
    checks.postBuild?.buildRunId !== edit.id ||
    checks.status !== 'succeeded' ||
    !checks.report?.passed ||
    !tree ||
    !unchanged ||
    !checks.result?.summary
  ) {
    throw fail('Cannot reconsider this goal without current checks on the exact rejected change.', 409);
  }
  return {
    ...(adopted ? { buildRunId: edit.id } : {}),
    checksRunId: checks.id,
    checks: checks.result.summary,
    reconsidering: rejection.id
  };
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
