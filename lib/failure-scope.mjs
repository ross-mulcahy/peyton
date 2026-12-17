import { nativeRequest } from './native-recovery.mjs';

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
// Older reports can qualify for an explicitly selected fresh check,
// never for confinement or repair on their own.
export function nativeAssertion(report, blocker, legacy = false) {
  const checks = report?.checks ?? [];
  const failed = checks.filter(c => c.passed !== true);
  const c = failed[0],
    request = nativeRequest(blocker),
    expected = request.builds;
  const rebuilt = Boolean(
    request.historical &&
    c?.nativeBuild &&
    /^\d+$/.test(c.nativeBuild) &&
    c.nativeBuild !== request.historical &&
    checks.some(x => x.kind === 'changed-source' && x.passed && x.runId === blocker.runId) &&
    checks.some(x => x.kind === 'build' && x.passed)
  );
  if (
    report?.passed !== false ||
    failed.length !== 1 ||
    c.kind !== 'native-smoke' ||
    (!rebuilt && (expected.length !== 1 || c.nativeBuild !== expected[0])) ||
    !blocker?.runId ||
    (!rebuilt && !checks.some(x => x.kind === 'worker-build' && x.passed && x.runId === blocker.runId)) ||
    (!legacy && (!c.assertionReport || c.exitCode !== 1)) ||
    !Array.isArray(c.details)
  )
    return false;
  const assertions = c.details.filter(d => d?.passed !== true);
  const name = assertions[0]?.name;
  return Boolean(
    assertions.length === 1 &&
    assertions[0]?.passed === false &&
    typeof name === 'string' &&
    name.trim() &&
    (c.error === 'Native smoke failed: the app reported: ' + name ||
      (rebuilt &&
        !legacy &&
        /^Native smoke failed: the app reported: [\w .-]{1,60} did not observe: [\w, .-]{1,180}$/.test(c.error))) &&
    !/sandbox|permission|credential|denied|timed? out|timeout|memory|enospc|enoent|spawn|signal|connection|network|disk full|keychain|signing|entitlement|security|unauthorized/i.test(
      name + ' ' + c.error
    )
  );
}

// Older versions recorded this exact refusal before any rebuild as a setup
// failure. No other setup failure is local evidence.
export function historicalRefusal(run) {
  const failed = run?.report?.checks?.filter(c => !c.passed) ?? [];
  return (
    !run?.failureKind &&
    failed.length === 1 &&
    failed[0].kind === 'setup' &&
    failed[0].error ===
      'Cannot reproduce the exact requested build from current checked files. No rebuild was attempted.'
  );
}

export function nativeEvidenceFailure(run, ticket, project) {
  const failed = run?.report?.checks?.filter(c => !c.passed) ?? [];
  return Boolean(
    project?.autonomy === 'L4' &&
    run?.type === 'verification' &&
    run.recoveryOf &&
    run.recoveryOf === ticket?.executionBlocker?.runId &&
    run.phaseId === ticket.executionBlocker.phaseId &&
    ticket.executionBlocker.revision === ticket.revision &&
    run.report?.passed === false &&
    failed.length &&
    ((historicalRefusal(run) && ticket.executionBlocker.owner === 'peyton') ||
      (run.failureKind === 'native_assertion' && nativeAssertion(run.report, ticket.executionBlocker)) ||
      (run.failureKind === 'native_evidence' &&
        failed.every(c => ['candidate-mismatch', 'required-evidence'].includes(c.kind))))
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
