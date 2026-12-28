import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { verificationStamp, verifiedForDependents } from './autonomy.mjs';
import { goalBudgetKnown, goalProvider } from './goal-delivery.mjs';
import { matchesGoalTicket, goalTestFloor } from './goal-schedule.mjs';
import { goalBaseTree } from './goal-join.mjs';
import { checkExecutionPlan } from './goal-structure.mjs';
import { goalTicketLimit, goalWorkerLimit } from './goal-plan.mjs';
import { missionBudgetAllows, runTokens } from './mission-budget.mjs';
import { planSignature } from './queue.mjs';
import { fail } from './store.mjs';
import { ticketView } from './ticket-folder.mjs';
import { reviewUnresolved } from './ticket-state.mjs';
import { scanFolder, treeFingerprint, workspacePaths } from './ticket-workspace.mjs';
import { lookupLimitMs } from './goal-worker-receipt.mjs';
import { recoverGoalWorker } from './goal-worker.mjs';
import { validateResult } from './workers.mjs';
import { runTimeLimit } from './run-limits.mjs';
import { passingChecks } from './verification.mjs';

const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const stale = () => fail('The saved build no longer matches the original goal and queue.', 409);

// Resume a dependency-closed verified prefix and, if present, completed
// remote replies whose return transfer was interrupted. Never replay a turn.
// Read deleted records too: losing a billed attempt must never restore funds.
export async function inspectGoalRestart(app, state, clock, signal) {
  const { store } = app;
  const snapshot = () => {
    const project = store.get('projects', state.projectId);
    const rows = table => store.where(table, 'projectId', project.id, { includeDeleted: true });
    return {
      project,
      provider: goalProvider(app, project.workspace),
      tickets: rows('tickets'),
      jobs: rows('queue'),
      history: rows('runs')
    };
  };
  const saved = snapshot();
  const { project, provider, tickets, jobs, history } = saved;
  const plan = history.find(r => r.id === state.goalRunId);
  const ids = state.ticketIds;
  const interrupted = history.filter(r => r.status === 'interrupted');
  const pending = [];
  const inFlight = r =>
    interrupted.includes(r) &&
    r.type === 'execute' &&
    r.allowEdits &&
    !r.outputRetry &&
    !r.goalChange &&
    !r.parallel &&
    !r.resumeAttempt;
  const remaining = run => Date.parse(run.startedAt) + runTimeLimit(project).ms - clock();
  if (
    interrupted.length > goalWorkerLimit ||
    !project.goalProject ||
    project.autonomy !== 'L3' ||
    state.level !== 'L3' ||
    !state.scoped ||
    !state.runId ||
    state.status !== 'running' ||
    state.ownerStopped ||
    state.stopKind ||
    state.stoppedAt ||
    state.delivery ||
    state.packaging ||
    state.checkingInbox ||
    state.recovery ||
    state.reconciliation ||
    state.trial ||
    state.preflightHolds?.length ||
    !state.limits?.subscriptionOnly ||
    !state.limits.localWorkers ||
    !provider ||
    project.isolation !== 'ticket' ||
    !project.localWorkers ||
    !project.initialTree ||
    project.path !== join(app.goalRoot ?? join(homedir(), 'Peyton Builds'), project.id, 'Source') ||
    project.folderAccess?.mode !== 'read-write' ||
    project.folderAccess.path !== project.path ||
    plan?.type !== 'scope' ||
    plan.status !== 'succeeded' ||
    !plan.imported ||
    plan.provider !== provider ||
    !same(plan.context?.project, project) ||
    !same(plan.importedTicketIds, ids) ||
    !ids.length ||
    ids.length > goalTicketLimit ||
    new Set(ids).size !== ids.length ||
    tickets.length !== ids.length ||
    jobs.length !== ids.length ||
    history.some(
      r =>
        r.restoredAt ||
        r.deletedAt ||
        (r.id !== plan.id &&
          (r.missionId !== state.runId ||
            !ids.includes(r.ticketId) ||
            !['execute', 'verification', 'review'].includes(r.type) ||
            (!['succeeded', 'failed'].includes(r.status) && !inFlight(r)) ||
            !Number.isFinite(Date.parse(r.startedAt)) ||
            r.startedAt < state.startedAt ||
            r.provider !== (r.type === 'verification' ? 'local' : provider)))
    )
  )
    throw stale();

  const budgetOK = (ledger = history) => {
    if (
      !runTokens(plan) ||
      runTokens(plan) !== state.budget?.spent ||
      state.budget.startedAt !== plan.startedAt ||
      state.budget.charged ||
      !Number.isSafeInteger(state.limits.maxTokens) ||
      !Number.isSafeInteger(state.limits.maxMinutes) ||
      plan.goal?.maxTokens !== state.limits.maxTokens ||
      plan.goal?.maxMinutes !== state.limits.maxMinutes ||
      Date.parse(state.startedAt) < Date.parse(plan.startedAt) ||
      Date.parse(state.startedAt) > clock() ||
      !goalBudgetKnown(state, ledger) ||
      !missionBudgetAllows(state, ledger, clock())
    )
      throw fail('The original time or token budget is exhausted or incomplete.', 409);
  };
  budgetOK(history.filter(r => !inFlight(r)));
  if ((await realpath(project.path)) !== project.path) throw stale();
  if (treeFingerprint(await scanFolder(project.path, { goal: true })) !== project.initialTree) throw stale();
  if (checkExecutionPlan(plan, state, project).length !== ids.length) throw stale();
  const done = new Set();
  for (const [i, id] of ids.entries()) {
    signal.throwIfAborted();
    const ticket = tickets.find(t => t.id === id);
    const job = jobs.find(j => j.ticketId === id);
    const runs = history.filter(r => r.ticketId === id);
    const phase = ticket?.phases[0];
    const active = runs.find(inFlight);

    if (
      !ticket ||
      !job ||
      ticket.deletedAt ||
      job.deletedAt ||
      ticket.goalRunId !== plan.id ||
      ticket.workspace !== project.workspace ||
      ticket.provider !== provider ||
      ticket.revision !== 1 ||
      !matchesGoalTicket(plan, project, ticket, i) ||
      (active ? ticket.condition !== 'interrupted' : ticket.condition) ||
      ticket.questions?.length ||
      reviewUnresolved(ticket) ||
      ticket.executionBlocker ||
      ticket.phases.length !== 1 ||
      phase.name !== 'Build' ||
      phase.checksPending ||
      phase.reviewPending ||
      job.missionId !== state.runId ||
      job.mode !== 'continue' ||
      job.accessMode !== 'inherit' ||
      job.first?.provider !== provider ||
      job.workspace !== project.workspace ||
      job.firstPhaseId !== phase.id ||
      job.signature !== planSignature(ticket, project) ||
      job.pauseRequested ||
      job.manualPause ||
      job.autopilotPaused ||
      (active ? job.waitingOn !== 'failure' : job.waitingOn) ||
      job.completion ||
      !same(
        job.runIds,
        runs.map(r => r.id)
      ) ||
      runs.some(r => r.queueId !== job.id || r.revision !== ticket.revision)
    )
      throw stale();
    if (active) {
      const copy = ticket.workCopy;
      if (
        runs.length !== 1 ||
        job.status !== 'paused' ||
        job.activeRunId !== active.id ||
        ticket.status !== 'ready' ||
        ticket.verified ||
        phase.status !== 'pending' ||
        active.phaseId !== phase.id ||
        ticket.restoredAt ||
        job.restoredAt ||
        active.usage ||
        remaining(active) <= 0 ||
        ticket.dependencies.some(id => !done.has(id)) ||
        copy?.status !== 'active' ||
        copy.folder !== project.path ||
        copy.path !== workspacePaths(app.dataDir, project.id, id, project.path).tree ||
        (await realpath(copy.path)) !== copy.path ||
        !same(active.context?.project, { ...ticketView(project, ticket), permissions: [], localWorkers: true }) ||
        !same(active.context?.ticket?.workCopy, copy) ||
        !/^[a-zA-Z0-9_-]+$/.test(active.id)
      )
        throw stale();
      const unresolved = [];
      const base = await goalBaseTree(store, project, ticket, unresolved);
      if (unresolved.length || treeFingerprint(await scanFolder(copy.path, { goal: true })) !== base) throw stale();
      pending.push({ run: active, job, ticket, project, base });
      continue;
    }
    if (job.status !== 'completed') {
      if (
        !['queued', 'blocked'].includes(job.status) ||
        job.activeRunId ||
        ticket.status !== 'ready' ||
        phase.status !== 'pending' ||
        ticket.verified ||
        ticket.workCopy ||
        runs.length
      )
        throw fail('Work was interrupted away from a verified ticket boundary.', 409);
      continue;
    }
    if (ticket.dependencies.some(id => !done.has(id))) throw stale();
    const unresolved = [];
    let expected = await goalBaseTree(store, project, ticket, unresolved);
    if (unresolved.length) throw stale();
    const stamp = verificationStamp(ticket, runs);
    const count = runs.find(r => r.id === stamp?.checksRunId)?.report?.checks?.[0]?.tests?.count;
    for (const run of runs.filter(r => r.type === 'execute' && r.allowEdits)) {
      if (run.goalChange?.before !== expected) throw stale();
      expected = run.goalChange.after;
    }
    const copy = ticket.workCopy;
    if (
      !Number.isSafeInteger(count) ||
      count < Math.max(1, goalTestFloor(store, project, ticket)) ||
      !verifiedForDependents(ticket) ||
      !stamp ||
      !('tree' in stamp) ||
      stamp.tree !== expected ||
      ['buildRunId', 'checksRunId', 'reviewRunId', 'tree'].some(key => stamp[key] !== ticket.verified[key]) ||
      runs.at(-1)?.id !== stamp.reviewRunId ||
      (job.activeRunId && job.activeRunId !== stamp.reviewRunId) ||
      copy?.status !== 'active' ||
      copy.folder !== project.path ||
      copy.path !== workspacePaths(app.dataDir, project.id, id, project.path).tree ||
      (await realpath(copy.path)) !== copy.path ||
      (await passingChecks(ticketView(project, ticket), ticket, runs))?.runId !== stamp.checksRunId
    )
      throw fail('Previously verified work changed or lacks its original evidence.', 409);
    done.add(id);
  }
  signal.throwIfAborted();
  const completed = done.size;
  if (!pending.length && state.restart?.completed >= completed)
    throw fail('This build already resumed once without reaching another verified ticket.', 409);
  if (interrupted.length !== pending.length) throw stale();
  // Fetch before changing any queue row. Keep capabilities out of the store
  // and validate the original complete event prefix beyond the UI window.
  const replies = [];
  const until = Date.parse(state.budget.startedAt) + state.limits.maxMinutes * 60000;
  async function retrieve(entry) {
    const { run, base, ticket } = entry;
    try {
      const ms = Math.min(lookupLimitMs, remaining(run), until - clock());
      if (ms <= 0) throw stale();
      const reply = await recoverGoalWorker(
        {
          run: { ...run, events: store.runEvents(run.id, { limit: -1 }) },
          signal: AbortSignal.any([signal, AbortSignal.timeout(ms)]),
          directory: ticket.workCopy.path,
          artifactDir: join(app.dataDir, 'runs', run.id)
        },
        validateResult
      );
      if (!reply || reply.base !== base) throw stale();
      return { ...entry, reply };
    } catch {
      throw fail(
        'A private worker reply is missing, expired or no longer matches. The coding turn was not repeated.',
        409
      );
    }
  }
  // Bound simultaneous SSH handshakes and let each batch settle before
  // releasing the recovery slot, including on an invalid reply.
  for (let i = 0; i < pending.length; i += 4) {
    const batch = await Promise.allSettled(pending.slice(i, i + 4).map(retrieve));
    for (const result of batch) {
      if (result.status === 'rejected') throw result.reason;
      replies.push(result.value);
    }
  }
  signal.throwIfAborted();
  if (
    !same(saved, snapshot()) ||
    !same(state, store.get('local_settings', state.id)) ||
    replies.some(({ run }) => remaining(run) <= 0)
  )
    throw stale();
  budgetOK(
    history.map(run => (inFlight(run) ? { ...run, usage: replies.find(entry => entry.run === run).reply.usage } : run))
  );
  return {
    restart: {
      completed,
      at: new Date(clock()).toISOString(),
      ...(replies.length ? { recoveredReplies: replies.length } : {})
    },
    replies
  };
}
