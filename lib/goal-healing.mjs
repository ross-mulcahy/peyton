import { goalStepLimit } from './browser-verification.mjs';
import { splitAdvice } from './goal-subtasks.mjs';
import { setTimeout as sleep } from 'node:timers/promises';

// Retry only a host-reported spawn failure before a process existed. Never
// replay a started command, infer from product output, or reset the mission.
const transient = new Set(['EAGAIN', 'EMFILE', 'ENFILE', 'ENOMEM', 'ETXTBSY', 'EINTR']);
export async function goalCheck(start, signal, onEvent) {
  const first = await start();
  if (first.passed || first.exitCode !== null || !transient.has(first.spawnFailure)) return first;
  signal.throwIfAborted();
  onEvent({
    type: 'status',
    text: 'Test runner could not start (' + first.spawnFailure + '). Retrying once on the same isolated copy.'
  });
  await sleep(500, undefined, { signal });
  signal.throwIfAborted();
  return { ...(await start()), launchRetry: first.spawnFailure };
}

// Only fixed instructions and numeric positions enter the host guidance.
// Test names, worker prose and raw output stay in the normal evidence channel.
function symptom(run) {
  if (run.type === 'review') {
    const ids = [
      ...new Set(
        [
          ...(run.review.criteria ?? []).filter(c => c.status === 'not_met').map(c => c.id),
          ...(run.review.findings ?? []).filter(f => f.severity !== 'minor').map(f => f.breaks)
        ].filter(id => typeof id === 'string' && /^AC[1-9]\d{0,3}$/.test(id))
      )
    ]
      .sort()
      .slice(0, 8);
    return {
      key: 'review:' + ids.join(','),
      focus:
        'Trace each blocking finding' +
        (ids.length ? ' (' + ids.join(', ') + ')' : '') +
        ' to an observable result in the current implementation. Demonstrate the correction with a focused regression or the required tracked deliverable. A reviewer cannot see a worker summary.'
    };
  }
  const check = run.report.checks?.find(c => !c.passed);
  if (!check) return;
  if (check.spawnFailure)
    return {
      key: 'launch',
      focus:
        'The host could not launch the isolated test runner. No product test ran. Check the required runtime and launch configuration. Do not edit working code to mask a host failure or report a passing test.'
    };
  if (check.kind === 'browser-ui') {
    const steps = check.checks ?? [];
    const failed = steps.find(s => !s.passed);
    const viewport = ['desktop', 'mobile'].find(v => v === failed?.viewport);
    const step = viewport && steps.filter(s => s.viewport === viewport).indexOf(failed) + 1;
    const where = step && step <= goalStepLimit ? ' at ' + viewport + ' step ' + step : '';
    return {
      key: 'browser' + where,
      focus:
        'Inspect the browser journey' +
        where +
        ' in peyton.browser.json. Trace the preceding action through the event handler, saved state and rendered result. Preserve the assertions and fix the first divergent state.'
    };
  }
  const failure = check.failure;
  const key = JSON.stringify([check.kind, check.exitCode, failure?.cause, failure?.exception, failure?.tests]);
  if (check.kind === 'setup')
    return {
      key,
      focus:
        'Check the failing host prerequisite before editing implementation. Compare tracked paths, integration markers, test discovery and launch instructions with the ticket requirements.'
    };
  if (failure?.writableDirectory === 'PEYTON_TEST_OUTPUT_DIR')
    return {
      key,
      focus:
        'Use a unique fixture directory under PEYTON_TEST_OUTPUT_DIR for test writes and clean it up. Preserve the read-only source and sandbox.'
    };
  if (check.kind === 'test' && check.exitCode === 0)
    return {
      key,
      focus:
        'A successful exit did not satisfy the host. Check the required file set, test discovery and inherited passing count. Restore missing coverage without padding counts.'
    };
  return {
    key,
    focus:
      'Isolate the first failed case and trace its input through the real caller. Compare expected and actual output at the first divergence. Verify the smallest correction and rerun the full suite.'
  };
}

export function goalRepairAdvice(store, run, project, ticket, phase) {
  if (
    !project.goalProject ||
    !ticket?.goalRunId ||
    !run.queueId ||
    !run.allowEdits ||
    run.type !== 'execute' ||
    !['checks_failed', 'review_changes'].includes(ticket.condition)
  )
    return '';
  // The prompt is also prepared before the mission ID is copied onto the run.
  const job = store.get('queue', run.queueId),
    missionId = job?.missionId;
  if (!missionId || (run.missionId && run.missionId !== missionId)) return '';
  const history = store
    .where('runs', 'ticketId', ticket.id)
    .filter(
      r =>
        r.id !== run.id &&
        r.phaseId === phase?.id &&
        r.revision === ticket.revision &&
        r.projectId === project.id &&
        r.queueId === run.queueId
    );
  const latest = history.at(-1);
  if (latest?.missionId !== missionId) return '';
  const subtask = splitAdvice(job, ticket, phase, latest);
  if (subtask) return subtask;
  const failures = history.filter(
    r =>
      r.missionId === latest.missionId &&
      ((r.type === 'verification' && r.postBuild && r.status === 'failed' && r.report?.passed === false) ||
        (r.type === 'review' &&
          r.status === 'succeeded' &&
          r.review?.verdict === 'changes_requested' &&
          !r.verificationRoute))
  );
  if (failures.at(-1) !== latest) return '';
  const current = symptom(latest);
  if (!current) return '';
  const previous = failures.at(-2);
  let advice = '';
  if (
    previous?.postBuild?.buildRunId &&
    previous.postBuild.buildRunId === latest.postBuild?.buildRunId &&
    job.goalReplans?.some(step => step.runId === previous.id && step.replay?.buildId === previous.postBuild.buildRunId)
  )
    advice = 'A fresh replay failed on the same captured build before another edit. ';
  else if (previous && current.key !== 'launch') {
    const tree = r =>
      r.type === 'review'
        ? history.find(c => c.id === r.reviewOf?.checksRunId)?.report?.tree
        : history.find(c => c.id === r.postBuild.buildRunId)?.goalChange?.after;
    if (tree(latest) && tree(latest) === tree(previous))
      advice =
        'The previous repair left the tested files unchanged. Address the missing behavior or proof in the assigned files. ';
    else if (current.key === symptom(previous)?.key)
      advice =
        'The same failure pattern persisted after the last repair. Test a different root cause before editing again. Compare the failing path with a working case. ';
    else
      advice = 'The failure pattern changed. Preserve the earlier fix and check whether it introduced a regression. ';
  }
  return (
    'GOAL REPAIR. ' +
    advice +
    current.focus +
    ' Keep the assigned scope, acceptance criteria, permissions and all existing checks intact.\n'
  );
}
