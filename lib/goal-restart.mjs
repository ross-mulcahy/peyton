import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { verificationStamp, verifiedForDependents } from './autonomy.mjs';
import { goalBudgetKnown, goalProvider } from './goal-delivery.mjs';
import { goalDraft, goalTicketLimit } from './goal-plan.mjs';
import { missionBudgetAllows, runTokens } from './mission-budget.mjs';
import { planSignature } from './queue.mjs';
import { fail } from './store.mjs';
import { ticketView } from './ticket-folder.mjs';
import { reviewUnresolved } from './ticket-state.mjs';
import { scanFolder, treeFingerprint, workspacePaths } from './ticket-workspace.mjs';
import { passingChecks } from './verification.mjs';

const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const stale = () => fail('The saved build no longer matches the original goal and queue.', 409);

// A restart can continue a prefix of independently verified tickets followed
// by untouched tickets. It cannot replay an active turn, review or delivery.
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
  if (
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
    ids.length !== plan.result?.tickets?.length ||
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
            !['succeeded', 'failed'].includes(r.status) ||
            !Number.isFinite(Date.parse(r.startedAt)) ||
            r.startedAt < state.startedAt ||
            r.provider !== (r.type === 'verification' ? 'local' : provider)))
    )
  )
    throw stale();

  const budgetOK = () => {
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
      !goalBudgetKnown(state, history) ||
      !missionBudgetAllows(state, history, clock())
    )
      throw fail('The original time or token budget is exhausted or incomplete.', 409);
  };
  budgetOK();
  if ((await realpath(project.path)) !== project.path) throw stale();
  if (treeFingerprint(await scanFolder(project.path, { goal: true })) !== project.initialTree) throw stale();
  let completed = 0,
    expected = project.initialTree;
  for (const [i, id] of ids.entries()) {
    signal.throwIfAborted();
    const ticket = tickets.find(t => t.id === id);
    const job = jobs.find(j => j.ticketId === id);
    const runs = history.filter(r => r.ticketId === id);
    const phase = ticket?.phases[0];
    const final = i === ids.length - 1;
    const draft = goalDraft(plan.result.tickets[i], final, project);
    if (
      !ticket ||
      !job ||
      ticket.deletedAt ||
      job.deletedAt ||
      ticket.goalRunId !== plan.id ||
      ticket.workspace !== project.workspace ||
      ticket.provider !== provider ||
      ticket.revision !== 1 ||
      ticket.goalFinal !== final ||
      ['title', 'requirements', 'acceptance', 'riskFirst'].some(
        field => (ticket[field] ?? '') !== (draft[field] ?? '').trim()
      ) ||
      !same(ticket.dependencies, ids.slice(Math.max(0, i - 1), i)) ||
      ticket.condition ||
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
      job.waitingOn ||
      job.completion ||
      !same(
        job.runIds,
        runs.map(r => r.id)
      ) ||
      runs.some(r => r.queueId !== job.id || r.revision !== ticket.revision)
    )
      throw stale();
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
    const stamp = verificationStamp(ticket, runs);
    for (const run of runs.filter(r => r.type === 'execute' && r.allowEdits)) {
      if (run.goalChange?.before !== expected) throw stale();
      expected = run.goalChange.after;
    }
    const copy = ticket.workCopy;
    if (
      i !== completed ||
      !verifiedForDependents(ticket) ||
      !stamp ||
      !('tree' in stamp) ||
      stamp.tree !== expected ||
      ['buildRunId', 'checksRunId', 'reviewRunId', 'tree'].some(key => stamp[key] !== ticket.verified[key]) ||
      runs.at(-1)?.id !== stamp.reviewRunId ||
      (job.activeRunId && job.activeRunId !== stamp.reviewRunId) ||
      copy?.status !== 'active' ||
      copy.folder !== project.path ||
      copy.basedOn !== (ids[i - 1] ?? null) ||
      copy.path !== workspacePaths(app.dataDir, project.id, id, project.path).tree ||
      (await realpath(copy.path)) !== copy.path ||
      (await passingChecks(ticketView(project, ticket), ticket, runs))?.runId !== stamp.checksRunId
    )
      throw fail('Previously verified work changed or lacks its original evidence.', 409);
    completed++;
  }
  signal.throwIfAborted();
  if (state.restart?.completed >= completed)
    throw fail('This build already resumed once without reaching another verified ticket.', 409);
  if (!same(saved, snapshot()) || !same(state, store.get('local_settings', state.id))) throw stale();
  budgetOK();
  return { completed, at: new Date(clock()).toISOString() };
}
