// Only Peyton-owned failure categories may be confined. Unknown errors, cancellation,
// infrastructure/security failures and shared folders still stop the entire project.
export function localCheckFailure(report) {
  const failed = report?.checks?.filter(c => !c.passed) ?? [];
  return (
    failed.length > 0 &&
    failed.every(c => {
      const text = `${c.error ?? ''} ${c.logTail ?? ''}`;
      return (
        c.kind === 'test' &&
        Number.isInteger(c.exitCode) &&
        c.exitCode >= 0 &&
        c.exitCode < 126 &&
        !/sandbox|permission|credential|denied|timed? out|out of memory|enospc|enoent|spawn|signal|connection refused|network|disk full/i.test(
          text
        ) &&
        (c.tests?.status === 'zero' ||
          /AssertionError|ERR_ASSERTION|\bassert.*failed|\bnot ok\s+\d+|\b[1-9]\d*\s+(?:failed|failing)\b/i.test(text))
      );
    })
  );
}
export function nativeEvidenceFailure(run, ticket, project) {
  const failed = run?.report?.checks?.filter(c => !c.passed) ?? [];
  return Boolean(
    project?.autonomy === 'L4' &&
    run?.type === 'verification' &&
    run.failureKind === 'native_evidence' &&
    run.recoveryOf &&
    run.recoveryOf === ticket?.executionBlocker?.runId &&
    run.phaseId === ticket.executionBlocker.phaseId &&
    ticket.executionBlocker.revision === ticket.revision &&
    run.report?.passed === false &&
    failed.length &&
    failed.every(c => ['candidate-mismatch', 'required-evidence'].includes(c.kind))
  );
}
export function containedFailure(run, ticket, project) {
  const copy = ticket?.workCopy;
  return Boolean(
    run?.status === 'failed' &&
    (nativeEvidenceFailure(run, ticket, project) ||
      ['test_integrity', 'risk_probe', 'local_tests'].includes(run.failureKind) ||
      (project?.autonomy === 'L4' &&
        run.failureKind === 'command_mismatch' &&
        run.type === 'execute' &&
        run.allowEdits &&
        run.claimCheck?.passed === false &&
        run.claimCheck.mismatches?.length &&
        run.rejectedResult?.outcome === 'completed')) &&
    run.ticketId === ticket?.id &&
    run.projectId === project?.id &&
    run.revision === ticket?.revision &&
    project.isolation === 'ticket' &&
    copy?.status === 'active' &&
    copy.folder === project.path &&
    copy.path &&
    copy.path !== project.path &&
    run.context?.project?.path === copy.path &&
    run.context.project.projectFolder === project.path &&
    run.context?.ticket?.workCopy?.path === copy.path &&
    !run.appConnector &&
    (!run.recoveryOf || nativeEvidenceFailure(run, ticket, project))
  );
}
