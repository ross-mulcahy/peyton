import { createHash } from 'node:crypto';
import { id, now, fail } from './store.mjs';
import { assignment } from './planning.mjs';
import { ticketView } from './ticket-folder.mjs';
import { testProfile, evidenceFingerprint } from './verification.mjs';
import { activeSigning } from './code-signing.mjs';
import { planSignature, continuationSignature, planUnchanged, maxCheckFixAttempts } from './queue.mjs';
import { nativeRequest, desktopObstacle } from './native-recovery.mjs';
import { nativeAssertion } from './failure-scope.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const clip = (text, n) =>
  String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, n);

// Work packages stay under the approved ticket. Each remains unverified
// until there is new evidence. Splitting the board is still an owner action.
export function replanFor(ticket, run, reason) {
  const criteria = (ticket.acceptance ?? '').split(/(?:\n+|\s+(?=(?:AC\s*)?\d+[):.]\s))/i).filter(s => s.trim());
  const failed = run?.report?.checks?.find(c => !c.passed);
  const detail = clip(
    failed?.error || failed?.name || run?.review?.summary || ticket.executionBlocker?.reason || reason,
    350
  );
  const desktop = reason === 'desktop';
  const viewport = /in[- ]frame|viewport|clipp|visibility|out of frame/i.test(detail);
  const observation = desktop
    ? 'Desktop interaction evidence'
    : viewport
      ? 'Visible content'
      : reason === 'command_mismatch'
        ? 'Execution record'
        : reason === 'test_integrity'
          ? 'Test coverage'
          : reason === 'risk_probe'
            ? 'Risk probe'
            : 'Failing check';
  const focus = new Set(detail.toLowerCase().match(/[a-z]{5,}/g) ?? []);
  const affected = criteria.filter(
    c => [...focus].some(w => c.toLowerCase().includes(w)) || (desktop && /recording|click|shortcut|menu/i.test(c))
  );
  const primary = affected.length ? affected : criteria.slice(0, 1);
  const preserved = criteria.filter(c => !primary.includes(c));
  const strategy =
    reason === 'repeated_rejections'
      ? 'Turn the most recent owner feedback into one observable example. Compare it with the original criteria and isolate the smallest rejected behavior.'
      : reason === 'review_rounds_exhausted'
        ? 'Separate the unresolved review finding from the accepted changes. Demonstrate that finding with a focused check before another review.'
        : desktop
          ? 'Separate the offline functional checks from the requested interaction and comparison evidence.'
          : viewport
            ? 'Measure the element and viewport independently. Reproduce the smallest failing render before changing layout or capture.'
            : reason === 'command_mismatch'
              ? 'Reconcile each claimed command against the activity log. Rerun only missing checks and record their exits.'
              : reason === 'test_integrity'
                ? 'Restore the existing assertions and reproduce the failure against an unchanged test baseline.'
                : reason === 'risk_probe'
                  ? 'Isolate the highest-risk assumption in a minimal observable experiment before implementation.'
                  : 'Reproduce one failing assertion in isolation. Trace its inputs and change only the smallest responsible component.';
  const alternative = desktop
    ? 'Use an offline interaction trace for diagnosis while retaining the original recording and negative control as open requirements.'
    : viewport
      ? 'Capture the initial viewport and a second view scrolled to the affected element, or take a full-page capture. Preserve all original visibility requirements.'
      : reason === 'command_mismatch'
        ? 'Use the approved project verification profile as independent evidence for supported checks.'
        : 'Compare a minimal fixture against the last passing behavior and test the boundary independently before retrying the full workflow.';
  const steps = [
    { title: observation, detail: strategy, criteria: primary },
    { title: desktop ? 'Collect separate evidence' : 'Try an alternative', detail: alternative, criteria: [] },
    {
      title: 'Regression checks',
      detail:
        'Recheck the remaining criteria against the same candidate and retain the evidence. Keep owner decisions open.',
      criteria: preserved
    }
  ];
  return { ticketId: ticket.id, revision: ticket.revision, sourceRunId: run?.id, reason, detail, steps, alternative };
}
export function replanNote(plan) {
  return [
    'Replan after ' + plan.sourceRunId + ' · ' + plan.detail,
    ...plan.steps.map(
      (s, i) => i + 1 + '. ' + s.detail + (s.criteria.length ? ' ' + clip(s.criteria.join(' '), 420) : '')
    )
  ]
    .join('\n')
    .slice(0, 2500);
}

export function desktopReplan(ticket, project) {
  const request = nativeRequest(ticket.executionBlocker);
  if (!desktopObstacle(request, project.testProfile)) return null;
  return replanFor(ticket, { id: ticket.executionBlocker.runId }, 'desktop');
}

// An evidence-only run leaves its queue entry untouched. Reconcile against
// the most recent run, never an older failure still named on the queue.
export function heldReplan(app, project, ticket, job) {
  if (
    project.autonomy !== 'L4' ||
    project.isolation !== 'ticket' ||
    job?.status !== 'paused' ||
    job.waitingOn !== 'failure' ||
    job.manualPause ||
    job.pauseRequested ||
    job.appConnectorOnly ||
    job.mode !== 'continue' ||
    job.accessMode !== 'inherit' ||
    !planUnchanged(job, ticket, project) ||
    ticket.executionBlocker?.owner !== 'peyton' ||
    !ticket.executionBlocker.runId ||
    project.folderAccess?.mode !== 'read-write' ||
    project.folderAccess.path !== project.path ||
    ticket.phases.some(
      p =>
        p.checksPending ||
        p.reviewPending ||
        p.checkFailures > maxCheckFixAttempts ||
        p.reviewFailures > maxCheckFixAttempts
    )
  )
    return null;
  const history = app.store.where('runs', 'ticketId', ticket.id);
  const run = history.filter(r => ['execute', 'verification', 'review'].includes(r.type)).at(-1);
  const copy = ticket.workCopy,
    block = ticket.executionBlocker,
    phase = ticket.phases.find(p => p.status !== 'completed');
  if (
    !run?.id ||
    run.type !== 'verification' ||
    run.status !== 'failed' ||
    run.projectId !== project.id ||
    run.queueId !== job.id ||
    run.revision !== ticket.revision ||
    run.phaseId !== phase?.id ||
    run.recoveryOf !== block.runId ||
    run.ticketId !== ticket.id ||
    job.ticketId !== ticket.id ||
    job.projectId !== project.id ||
    block.phaseId !== phase?.id ||
    block.revision !== ticket.revision ||
    !phase ||
    run.appConnector ||
    run.postBuild ||
    run.report?.passed !== false ||
    (!run.evidenceMissionId && run.id !== job.activeRunId) ||
    copy?.status !== 'active' ||
    copy.folder !== project.path ||
    copy.path === project.path ||
    !copy.path ||
    run.context?.project?.path !== copy.path ||
    run.context.project.projectFolder !== project.path ||
    run.context?.ticket?.workCopy?.path !== copy.path ||
    run.context.ticket.executionBlocker?.runId !== block.runId ||
    JSON.stringify(run.context.project.testProfile) !== JSON.stringify(project.testProfile) ||
    JSON.stringify(run.context.project.signing) !== JSON.stringify(ticketView(project, ticket).signing) ||
    !Array.isArray(run.report.checks) ||
    !run.report.source?.sha256 ||
    !run.report.targets?.sha256 ||
    ticket.replans?.some(p => p.sourceRunId === run.id)
  )
    return null;
  const worker = history.find(r => r.id === block.runId);
  if (
    worker?.type !== 'execute' ||
    worker.status !== 'succeeded' ||
    worker.result?.outcome !== 'blocked' ||
    worker.projectId !== project.id ||
    worker.queueId !== job.id ||
    worker.phaseId !== phase.id ||
    worker.revision !== ticket.revision ||
    !worker.allowEdits ||
    worker.context?.project?.path !== copy.path ||
    worker.claimCheck?.passed !== true ||
    worker.testIntegrity?.passed !== true
  )
    return null;
  const signing = activeSigning(ticketView(project, ticket));
  if (
    signing &&
    !run.report.checks.some(
      c =>
        c.kind === 'code-signing' && c.passed && c.identitySha1 === signing.identitySha1 && c.bundle === signing.bundle
    )
  )
    return null;
  if (!nativeAssertion(run.report, block)) return null;
  const plan = replanFor(ticket, run, 'native_assertion');
  const fingerprint = digest({
    profile: testProfile(project.testProfile),
    source: run.report.source.sha256,
    targets: run.report.targets.sha256
  });
  return { ...plan, fingerprint, key: digest([plan, job.updatedAt, fingerprint, ticket.updatedAt]) };
}

export async function checkReplanInputs(app, project, selection) {
  const checked = new Set();
  if (!Array.isArray(selection)) return checked;
  for (const item of selection.filter(i => i?.replanKey)) {
    const t = app.store.get('tickets', item.ticketId);
    if (t.projectId !== project.id) throw fail('Choose a ticket in this project.', 409);
    const plan = heldReplan(app, project, t, app.queue.current(t.id));
    if (
      !plan ||
      plan.key !== item.replanKey ||
      plan.fingerprint !== (await evidenceFingerprint(ticketView(project, t)))
    )
      throw fail('The working copy or failed check changed. Review the plan again.', 409);
    checked.add(plan.key);
  }
  return checked;
}

// Called inside the same transaction as the mission start.
export function stageReplan(store, project, ticket, job, plan) {
  const at = now();
  const phase = ticket.phases.find(p => p.status !== 'completed');
  const next = {
    ...ticket,
    condition: 'checks_failed',
    status: 'ready',
    updatedAt: at,
    replans: [...(ticket.replans ?? []).slice(-9), { ...plan, at }],
    notes: [...(ticket.notes ?? []), { id: id(), source: 'autopilot', createdAt: at, text: replanNote(plan) }]
  };
  delete next.executionBlocker;
  delete next.verified;
  store.put('tickets', next);
  store.put('queue', {
    ...job,
    status: 'queued',
    reason: '',
    waitingOn: null,
    approval: null,
    activeRunId: null,
    first: assignment(phase.assignment ?? { provider: ticket.provider }),
    firstPhaseId: phase.id,
    autopilotPaused: false,
    signature: planSignature(next, project),
    continuationSignature: continuationSignature(next, project),
    updatedAt: at
  });
  return {
    ticketId: ticket.id,
    sourceRunId: plan.sourceRunId,
    jobId: job.id,
    revision: ticket.revision,
    reason: plan.reason,
    at
  };
}
