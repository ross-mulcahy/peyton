import { repository, collectSource } from './source-repository.mjs';
import { assessTestChanges, isTestFile } from './test-integrity.mjs';
import { ticketBudgetReason } from './mission-budget.mjs';
import { reviewApplies } from './code-review.mjs';
import { checksAfterBuild } from './verification.mjs';
import { reviewUnresolved } from './ticket-state.mjs';
import { workspacePaths } from './ticket-workspace.mjs';
import { fail, now } from './store.mjs';

// A stopped worker made no completion claim. Its immutable diff is input
// for verification, never evidence that the worker finished successfully.
export function checkpointCandidate(store, project, ticket, job, run) {
  const phase = ticket.phases.find(p => p.status !== 'completed');
  const checkpoint = run?.sourceCheckpoint;
  if (
    project.autonomy !== 'L4' ||
    project.isolation !== 'ticket' ||
    ticket.projectId !== project.id ||
    project.folderAccess?.mode !== 'read-write' ||
    project.folderAccess.path !== project.path ||
    ticket.workCopy?.status !== 'active' ||
    ticket.workCopy.folder !== project.path ||
    !job ||
    job.mode !== 'continue' ||
    job.manualPause ||
    job.appConnectorOnly ||
    job.accessMode !== 'inherit' ||
    (job.pauseRequested && !job.autopilotPaused) ||
    job.ticketId !== ticket.id ||
    job.projectId !== project.id ||
    !run ||
    run.queueId !== job.id ||
    run.id !== job.activeRunId ||
    run.type !== 'execute' ||
    run.status !== 'cancelled' ||
    !run.error?.startsWith(ticketBudgetReason) ||
    !run.tokenAllowance ||
    run.ticketId !== ticket.id ||
    run.projectId !== project.id ||
    run.revision !== ticket.revision ||
    run.phaseId !== phase?.id ||
    run.context?.project?.path !== ticket.workCopy.path ||
    !run.context.project.localWorkers ||
    !run.activityLedger?.files?.length ||
    !run.allowEdits ||
    run.failureKind ||
    run.testIntegrity?.passed === false ||
    !checkpoint?.changed ||
    checkpoint.branch !== 'peyton/PT-' + ticket.id ||
    !/^[a-f0-9]{40}$/.test(checkpoint.sha) ||
    ticket.condition !== 'cancelled' ||
    ticket.status !== 'ready' ||
    ticket.loopGuard ||
    ticket.executionBlocker ||
    ticket.appConnector ||
    ticket.liveConfirmation ||
    ticket.questions.some(q => !q.answer) ||
    reviewUnresolved(ticket) ||
    !phase ||
    phase.checksPending ||
    phase.reviewPending ||
    !checksAfterBuild(project, phase, ticket) ||
    !reviewApplies(store, { provider: run.provider, allowEdits: true, phase, changedFiles: 1 })
  )
    return;
  return { runId: run.id, sha: checkpoint.sha, phaseId: phase.id };
}

export function stageCheckpoint(store, ticket, job, checkpoint) {
  const at = now();
  const next = {
    ...ticket,
    condition: 'checks_pending',
    updatedAt: at,
    phases: ticket.phases.map(p =>
      p.id === checkpoint.phaseId
        ? {
            ...p,
            checksPending: { revision: ticket.revision, runId: checkpoint.runId, checkpoint, reviewAfter: true, at }
          }
        : p
    )
  };
  delete next.verified;
  store.put('tickets', next);
  store.put('queue', {
    ...job,
    status: 'queued',
    activeRunId: null,
    reason: 'Verify the saved edit before assigning another worker.',
    approval: null,
    waitingOn: null,
    autopilotPaused: false,
    pauseRequested: false,
    budgetHeld: false,
    updatedAt: at
  });
}

export async function checkpointChange(app, ticket, checkpoint) {
  const project = app.store.get('projects', ticket.projectId),
    run = app.store.get('runs', checkpoint.runId);
  const changed = () => fail('The saved edit or working copy changed. Check the current files before continuing.', 409);
  if (
    run.sourceCheckpoint?.sha !== checkpoint.sha ||
    run.ticketId !== ticket.id ||
    run.revision !== ticket.revision ||
    run.phaseId !== checkpoint.phaseId ||
    run.status !== 'cancelled' ||
    !run.error?.startsWith(ticketBudgetReason) ||
    !/^[a-f0-9]{40}$/.test(checkpoint.sha) ||
    project.isolation !== 'ticket' ||
    ticket.workCopy?.status !== 'active' ||
    ticket.workCopy.folder !== project.path ||
    ticket.workCopy.path !== workspacePaths(app.dataDir, project.id, ticket.id, project.path).tree
  )
    throw changed();
  const repo = await repository(app.dataDir, project.id),
    sha = checkpoint.sha;
  if (
    (await repo.refs())['peyton/PT-' + ticket.id] !== sha ||
    !(await repo.git('show', '-s', '--format=%s', sha)).includes(' · Cancelled edit · run ' + run.id + ' [skip ci]')
  )
    throw changed();
  const snapshot = await collectSource(ticket.workCopy.path, app.dataDir);
  if ((await repo.tree(snapshot)) !== (await repo.git('rev-parse', sha + '^{tree}'))) throw changed();
  const args = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames'];
  const files = (await repo.git(...args, '--name-only', sha + '^', sha, '--')).split('\n');
  const text = await repo.git(...args, sha + '^', sha, '--');
  if (!text || text.length > 80000 || files.length > 100 || text.includes('Binary files ')) throw changed();
  const tests = [];
  for (const path of files.filter(isTestFile)) {
    let before;
    if (await repo.git('ls-tree', sha + '^', '--', path))
      before = Buffer.from(await repo.git('show', sha + '^:' + path));
    tests.push({ path, before, after: snapshot.files.get(path)?.bytes });
  }
  if (!assessTestChanges(tests).passed) throw changed();
  return { text, files, attempts: 1, truncated: false };
}
