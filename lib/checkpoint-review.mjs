import { repository, collectSource } from './source-repository.mjs';
import { assessTestChanges, isTestFile } from './test-integrity.mjs';
import { workerYielded } from './mission-budget.mjs';
import { reviewApplies } from './code-review.mjs';
import { checksAfterBuild } from './verification.mjs';
import { reviewUnresolved } from './ticket-state.mjs';
import { workspacePaths } from './ticket-workspace.mjs';
import { fail, now } from './store.mjs';

// A stopped worker made no completion claim. Its immutable diff is input
// for verification, never evidence that the worker finished successfully.
export function checkpointCandidate(store, project, ticket, job, run) {
  return stoppedBuild(store, project, ticket, job, run, false);
}

// Reconciliation can inspect a stopped, unchanged copy. This is never a
// worker edit, and is not eligible for stageCheckpoint or a verification stamp.
export function stoppedBuild(store, project, ticket, job, run, unchanged) {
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
    !workerYielded(run) ||
    !run.tokenAllowance ||
    run.ticketId !== ticket.id ||
    run.projectId !== project.id ||
    run.revision !== ticket.revision ||
    run.phaseId !== phase?.id ||
    run.context?.project?.path !== ticket.workCopy.path ||
    !run.context.project.localWorkers ||
    (unchanged ? run.activityLedger?.files?.length !== 0 : !run.activityLedger?.files?.length) ||
    !run.allowEdits ||
    run.failureKind ||
    run.testIntegrity?.passed === false ||
    checkpoint?.changed !== !unchanged ||
    checkpoint.branch !== 'peyton/PT-' + ticket.id ||
    !/^[a-f0-9]{40}$/.test(checkpoint.sha) ||
    ticket.condition !== 'cancelled' ||
    ticket.status !== 'ready' ||
    ticket.loopGuard ||
    ticket.executionBlocker ||
    (ticket.appConnector &&
      !(
        unchanged &&
        ticket.appConnector.status === 'passed' &&
        ticket.appConnector.revision === ticket.revision &&
        ticket.reconciled?.revision === ticket.revision &&
        ticket.reconciled.phaseId === phase?.id &&
        ticket.reconciled.checkId &&
        ticket.reconciled.grantId &&
        ticket.reconciled.grantId === ticket.appConnector.grantId
      )) ||
    ticket.liveConfirmation ||
    ticket.questions.some(q => !q.answer) ||
    reviewUnresolved(ticket) ||
    !phase ||
    phase.checksPending ||
    phase.reviewPending ||
    !checksAfterBuild(project, phase, ticket) ||
    !reviewApplies(store, {
      workspace: project.workspace,
      provider: run.provider,
      allowEdits: true,
      phase,
      changedFiles: 1
    })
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
    run.id !== checkpoint.runId ||
    run.sourceCheckpoint?.sha !== checkpoint.sha ||
    project.isolation !== 'ticket' ||
    ticket.workCopy?.status !== 'active' ||
    ticket.workCopy.folder !== project.path ||
    ticket.workCopy.path !== workspacePaths(app.dataDir, project.id, ticket.id, project.path).tree
  )
    throw changed();
  const repo = await repository(app.dataDir, project.id),
    sha = checkpoint.sha;
  if ((await repo.refs())['peyton/PT-' + ticket.id] !== sha) throw changed();
  // An incremental review must cover the whole candidate, including edits
  // saved when a previous builder yielded to the budget monitor.
  const buildRunIds = [];
  let current = run,
    base,
    stepBase;
  while (current) {
    const commit = current.sourceCheckpoint?.sha;
    const stopped = workerYielded(current);
    if (
      !/^[a-f0-9]{40}$/.test(commit) ||
      current.type !== 'execute' ||
      current.ticketId !== ticket.id ||
      current.projectId !== project.id ||
      current.revision !== ticket.revision ||
      current.phaseId !== checkpoint.phaseId ||
      (!stopped && current.status !== 'succeeded') ||
      current.testIntegrity?.passed === false ||
      current.failureKind ||
      !current.sourceCheckpoint.changed ||
      buildRunIds.includes(current.id) ||
      buildRunIds.length >= (run.unit ? 48 : 4)
    )
      throw changed();
    const stage = current.regressionUpdate?.adopted ? 'Reviewed update' : stopped ? 'Cancelled edit' : 'After edit';
    if (
      !(await repo.git('show', '-s', '--format=%s', commit)).includes(
        ' · ' + stage + ' · run ' + current.id + ' [skip ci]'
      )
    )
      throw changed();
    buildRunIds.unshift(current.id);
    base = await repo.git('rev-parse', commit + '^');
    // A source-only correction may fix a test added by an earlier attempt
    // at this same step. Count the net diff since that step began.
    if (
      run.unit &&
      current.unit?.key === run.unit.key &&
      current.unit.index === run.unit.index &&
      current.unit.repair === run.unit.repair
    )
      stepBase = base;
    const link = current.unit ?? current.incremental;
    if (!link?.parentId) break;
    const parent = app.store.get('runs', link.parentId);
    if (parent.sourceCheckpoint?.sha !== base || link.sha !== base) throw changed();
    current = parent;
  }
  const snapshot = await collectSource(ticket.workCopy.path, app.dataDir);
  for (const [path, hash] of Object.entries(run.unit?.frozenTests ?? {})) {
    if (snapshot.files.get(path)?.hash !== hash)
      throw fail('A confirmed regression test changed. Restore it before continuing.', 409);
  }
  if ((await repo.tree(snapshot)) !== (await repo.git('rev-parse', sha + '^{tree}'))) throw changed();
  const args = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames'];
  const files = (await repo.git(...args, '--name-only', base, sha, '--')).split('\n');
  const text = await repo.git(...args, base, sha, '--');
  if (!text || text.length > 80000 || files.length > 100 || text.includes('Binary files ')) throw changed();
  const tests = [];
  for (const path of files.filter(isTestFile)) {
    let before;
    if (await repo.git('ls-tree', base, '--', path)) before = Buffer.from(await repo.git('show', base + ':' + path));
    tests.push({ path, before, after: snapshot.files.get(path)?.bytes });
  }
  if (!assessTestChanges(tests).passed) throw changed();
  // Compare to the immediate parent as well. A draft regression added
  // within this step is absent from the ticket's original base tree.
  const direct = run.unit?.sha ? (await repo.git(...args, '--name-only', run.unit.sha, sha, '--')).split('\n') : [];
  if (run.unitBudget?.failure && run.unit?.sha) {
    const paths = direct.filter(isTestFile);
    if (paths.length > 100) throw changed();
    for (const path of paths) {
      if (!(await repo.git('ls-tree', run.unit.sha, '--', path))) continue;
      const before = Buffer.from(await repo.git('show', run.unit.sha + ':' + path)),
        after = snapshot.files.get(path)?.bytes;
      if (
        !after ||
        assessTestChanges([{ path, before, after }]).findings.length ||
        !preservesRegression(before.toString(), after.toString(), run.unitBudget.failure)
      )
        throw fail('Correction removed or weakened test evidence. Restore the earlier regression checks.', 409);
    }
  }
  const stepFiles = run.regressionUpdate?.adopted
    ? run.regressionUpdate.stepFiles
    : run.unit
      ? (await repo.git(...args, '--name-only', stepBase, sha, '--')).split('\n')
      : undefined;
  return {
    text,
    files,
    ...(direct.length === 1 && !isTestFile(direct[0]) && direct[0].endsWith('.py') && snapshot.files.has(direct[0])
      ? { productionSource: direct[0] }
      : {}),
    startingSha: base,
    attempts: buildRunIds.length,
    buildRunIds,
    truncated: false,
    ...(stepFiles ? { stepFiles } : {})
  };
}

// Prevent a suite count from concealing removal of named failing tests or
// their assertions. Full checks and independent review remain mandatory.
export function preservesRegression(before, after, failure) {
  const assertions = text => (text.match(/\b(?:assert\w*|expect|XCTAssert\w*)\s*(?:\.|\()/g) ?? []).length;
  return (
    assertions(after) >= assertions(before) &&
    [...(failure.tests ?? []), ...(failure.cleared ?? [])].every(id => {
      const name = id.split('.').at(-1);
      return !before.includes(name) || after.includes(name);
    })
  );
}
