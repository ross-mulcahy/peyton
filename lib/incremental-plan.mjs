// Only host observations can establish a smaller job. The dispatch path
// separately checks Git, files and a fresh independent replay before spending.
export function incrementalPlan(ticket, phaseId, runs) {
  if (
    !ticket?.recoveryGroup ||
    ticket.condition !== 'checks_failed' ||
    ticket.status !== 'ready' ||
    ticket.phases.find(p => p.status !== 'completed')?.id !== phaseId ||
    !Array.isArray(ticket.recoveryGroup.protectedCases) ||
    ticket.workCopy?.status !== 'active' ||
    ticket.questions.some(q => !q.answer) ||
    ticket.loopGuard ||
    ticket.executionBlocker ||
    ticket.appConnector ||
    ticket.liveConfirmation
  )
    return;
  const recent = runs.filter(r => r.ticketId === ticket.id && ['execute', 'verification', 'review'].includes(r.type));
  const check = recent.at(-1),
    edit = recent.at(-2);
  if (
    check?.type !== 'verification' ||
    check.provider !== 'local' ||
    check.status !== 'failed' ||
    check.report?.passed !== false ||
    !check.report.managedSource ||
    !check.report.source?.sha256 ||
    !check.report.targets?.sha256 ||
    edit?.type !== 'execute' ||
    check.postBuild?.buildRunId !== edit.id ||
    [check, edit].some(
      r =>
        r.projectId !== ticket.projectId ||
        r.revision !== ticket.revision ||
        r.phaseId !== phaseId ||
        r.imported ||
        r.context?.project?.path !== ticket.workCopy.path ||
        r.context?.ticket?.requirements !== ticket.requirements ||
        r.context?.ticket?.acceptance !== ticket.acceptance
    ) ||
    !edit.allowEdits ||
    !edit.sourceCheckpoint?.changed ||
    edit.testIntegrity?.passed === false ||
    edit.failureKind ||
    (edit.status !== 'succeeded' &&
      !(edit.status === 'cancelled' && check.postBuild.checkpoint?.sha === edit.sourceCheckpoint.sha))
  )
    return;
  const broken = check.report.checks.filter(c => c.passed !== true);
  const qa = broken[0];
  if (
    broken.length !== 1 ||
    qa.kind !== 'independent-qa' ||
    !qa.replay?.seed ||
    qa.replay.seed !== ticket.recoveryGroup.seed ||
    !Array.isArray(qa.cases) ||
    !Array.isArray(qa.replay.observations)
  )
    return;
  const required = [...new Set([...(ticket.qaDefect?.caseIds ?? []), ...(edit.incremental?.regressionCases ?? [])])];
  const before = edit.incremental?.remaining ?? required;
  const remaining = required.filter(id => !qa.cases.includes(id));
  if (
    !remaining.length ||
    remaining.length >= before.length ||
    remaining.some(id => !before.includes(id)) ||
    [...ticket.recoveryGroup.protectedCases, ...(edit.incremental?.preserve ?? [])].some(id => !qa.cases.includes(id))
  )
    return;
  const states = (id, status) =>
    qa.replay.observations.some(r => r.id === id && r.states.length === 3 && r.states.every(s => s === status));
  if (!remaining.every(id => states(id, 'failed')) || !qa.cases.every(id => states(id, 'passed'))) return;
  return {
    checkId: check.id,
    parentId: edit.id,
    sha: edit.sourceCheckpoint.sha,
    remaining,
    preserve: qa.cases,
    correctionOf: edit.incremental?.reviewId ?? edit.incremental?.correctionOf,
    regressionCases: edit.incremental?.regressionCases ?? [],
    fixed: required.length - remaining.length,
    total: required.length
  };
}

// Bind a correction to the most recent complete, independently reviewed
// candidate. A reviewer finding is a lead until local QA reproduces it.
export function reviewedPlan(ticket, phaseId, runs) {
  if (
    !ticket?.recoveryGroup ||
    !ticket.qaDefect?.caseIds?.length ||
    ticket.phases.find(p => p.status !== 'completed')?.id !== phaseId ||
    ticket.status !== 'ready' ||
    ticket.condition !== 'review_changes' ||
    ticket.workCopy?.status !== 'active' ||
    ticket.questions.some(q => !q.answer) ||
    ticket.loopGuard ||
    ticket.executionBlocker ||
    ticket.appConnector ||
    ticket.liveConfirmation
  )
    return;
  const recent = runs.filter(r => r.ticketId === ticket.id && ['execute', 'verification', 'review'].includes(r.type));
  const review = recent.at(-1),
    check = recent.at(-2),
    edit = recent.at(-3),
    cp = review?.reviewOf?.checkpoint;
  if (
    !cp ||
    cp.phaseId !== phaseId ||
    review.type !== 'review' ||
    review.status !== 'succeeded' ||
    review.review?.verdict !== 'changes_requested' ||
    review.reviewOf.truncated ||
    !review.reviewOf.buildRunIds?.includes(cp.runId) ||
    check?.type !== 'verification' ||
    check.provider !== 'local' ||
    check.status !== 'succeeded' ||
    !check.report?.passed ||
    !check.report.managedSource ||
    check.postBuild?.buildRunId !== cp.runId ||
    check.postBuild.checkpoint?.sha !== cp.sha ||
    edit?.type !== 'execute' ||
    edit.id !== cp.runId ||
    edit.sourceCheckpoint?.sha !== cp.sha ||
    [review, check, edit].some(
      r =>
        r.imported ||
        r.projectId !== ticket.projectId ||
        r.revision !== ticket.revision ||
        r.phaseId !== phaseId ||
        r.context?.project?.path !== ticket.workCopy.path ||
        r.context?.ticket?.requirements !== ticket.requirements ||
        r.context.ticket?.acceptance !== ticket.acceptance
    )
  )
    return;
  const passed = check.report.checks.find(c => c.kind === 'independent-qa' && c.passed);
  const findings = review.review.findings?.filter(f => ['major', 'blocker'].includes(f.severity)) ?? [];
  if (!findings.length || !passed?.cases?.length || passed.replay?.seed !== ticket.recoveryGroup.seed) return;
  return {
    reviewId: review.id,
    checkId: check.id,
    parentId: cp.runId,
    sha: cp.sha,
    remaining: [],
    preserve: passed.cases,
    fixed: ticket.qaDefect.caseIds.length,
    total: ticket.qaDefect.caseIds.length,
    openFindings: findings.length
  };
}
