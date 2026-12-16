import { autonomyLevel, verifiedForDependents, dispatchBlockers } from './autonomy.mjs';
import { normalizedUsage } from './ai-usage.mjs';
import { midGate, planChangedReason, planUnchanged } from './queue.mjs';
import { id, now, fail } from './store.mjs';
import { containedFailure } from './failure-scope.mjs';
import { missionBudgetAllows } from './mission-budget.mjs';

// L3 · Project autopilot. Once the owner has agreed the tickets (imported a
// scoping run, or pressed Start), Peyton queues every open ticket in
// dependency order and lets the ordinary queue run them. Verified tickets
// unblock their dependants (L2 rules). A ticket that needs the owner, or waits
// on something outside Peyton, is skipped and listed in the project banner
// while independent tickets keep running; it is never approved for the owner.
// Peyton pauses the whole project, and says why, when nothing else can run, a
// shared/unknown run fails, or a time or token cap is reached. When nothing is left to run it writes a report for the owner's
// batch review. Every queue gate still applies; autopilot only adds Start
// clicks and stops.
//
// Autopilot state lives in local_settings, not on the project record, so that
// starting or stopping it does not change the project's plan signature.

export const autopilotDefaults = { maxMinutes: 240, maxTokens: 30_000_000 };
const terminalJobs = ['completed', 'cancelled'];
const stateKey = projectId => `autopilot:${projectId}`;

export function runTokens(run) {
  const raw = normalizedUsage((run.events ?? []).findLast(event => event.type === 'usage')?.usage);
  const usage = run.usage ? { ...raw, ...run.usage } : raw;
  return (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0);
}

// Prerequisites first; ties keep the project's ticket order.
export function dependencyOrder(tickets) {
  const byId = new Map(tickets.map(ticket => [ticket.id, ticket]));
  const ordered = [],
    seen = new Set();
  const visit = ticket => {
    if (seen.has(ticket.id)) return;
    seen.add(ticket.id);
    for (const key of ticket.dependencies ?? []) if (byId.has(key)) visit(byId.get(key));
    ordered.push(ticket);
  };
  for (const ticket of tickets) visit(ticket);
  return ordered;
}

/** @param {{ store: any, queue: any, notify: Function, clock?: () => number }} options */
export function createAutopilot({ store, queue, notify, clock = Date.now }) {
  let scheduled = false,
    closed = false;
  const read = projectId => {
    try {
      return store.get('local_settings', stateKey(projectId));
    } catch {
      return null;
    }
  };
  const write = (projectId, patch) =>
    store.put('local_settings', {
      ...(read(projectId) ?? { id: stateKey(projectId), projectId }),
      ...patch,
      updatedAt: now()
    });
  const projectTickets = projectId => store.where('tickets', 'projectId', projectId);
  const latestJob = ticketId =>
    queue
      .list()
      .filter(job => job.ticketId === ticketId)
      .at(-1);

  function start(projectId, limits = {}) {
    const project = store.get('projects', projectId);
    if (autonomyLevel(project) !== 'L3') throw fail('Set this project to L3 · Project autopilot first.', 409);
    if (read(projectId)?.status === 'running') throw fail('Project autopilot is already running.', 409);
    const maxMinutes = Number(limits.maxMinutes ?? autopilotDefaults.maxMinutes),
      maxTokens = Number(limits.maxTokens ?? autopilotDefaults.maxTokens);
    if (!Number.isFinite(maxMinutes) || maxMinutes < 1 || maxMinutes > 24 * 60)
      throw fail('Choose a time cap between 1 minute and 24 hours.');
    if (!Number.isSafeInteger(maxTokens) || maxTokens < 1000) throw fail('Choose a token cap of at least 1,000.');
    const open = dependencyOrder(projectTickets(projectId)).filter(
      ticket => ticket.status !== 'done' && ticket.phases.some(phase => phase.status !== 'completed')
    );
    if (!open.length) throw fail('This project has no open tickets to run.', 409);
    const ticketIds = [];
    for (const ticket of open) {
      const job = queue.current(ticket.id);
      // Starting autopilot is the owner's go-ahead on the current plan, so entries that were paused only
      // because the plan or project settings changed resume too.
      if (
        job &&
        ['paused', 'awaiting_approval'].includes(job.status) &&
        (job.autopilotPaused || (job.status === 'paused' && job.reason === planChangedReason))
      )
        queue.action(job.id, 'resume').catch(() => {});
      else if (!job) queue.enqueue({ ticketId: ticket.id, mode: 'continue', accessMode: 'inherit' });
      ticketIds.push(ticket.id);
    }
    const state = write(projectId, {
      runId: id(),
      status: 'running',
      startedAt: new Date(clock()).toISOString(),
      limits: { maxMinutes, maxTokens },
      ticketIds,
      stopReason: '',
      waiting: [],
      report: null
    });
    kick();
    return state;
  }

  // Pause every other open queue entry of the project, so nothing moves on
  // without the owner. Entries paused here resume together on the next Start.
  function haltProject(state) {
    for (const ticketId of state.ticketIds) {
      const job = queue.current(ticketId);
      if (!job || !['queued', 'blocked', 'running'].includes(job.status)) continue;
      store.put('queue', {
        ...job,
        ...(job.status === 'running'
          ? { pauseRequested: true, reason: 'Project autopilot stopped. Will pause after the current phase.' }
          : { status: 'paused', reason: 'Project autopilot stopped. Start it again to continue.', approval: null }),
        autopilotPaused: true,
        updatedAt: now()
      });
    }
  }
  // kind 'waiting' marks a stop because every open ticket needed the owner; any other stop (the owner's,
  // a failure, a cap) needs an explicit Start.
  function stop(projectId, reason = 'Stopped by you.', kind = 'stopped') {
    const state = read(projectId);
    if (state?.status !== 'running') throw fail('Project autopilot is not running.', 409);
    haltProject(state);
    const stopped = write(projectId, { status: 'stopped', stopReason: reason, stopKind: kind, stoppedAt: now() });
    const project = store.get('projects', projectId);
    notify({
      key: `autopilot:${state.runId}:stopped`,
      workspace: project.workspace,
      kind: 'attention',
      title: 'Project autopilot stopped',
      message: `${project.name}: ${reason}`
    });
    return stopped;
  }

  function report(state) {
    const tickets = state.ticketIds.map(key => {
      try {
        return store.get('tickets', key);
      } catch {
        return null;
      }
    });
    const runs = store
      .all('runs')
      .filter(run => state.ticketIds.includes(run.ticketId) && run.startedAt >= state.startedAt);
    return {
      tickets: tickets.filter(Boolean).map(ticket => ({
        id: ticket.id,
        title: ticket.title,
        status: ticket.status,
        verified: verifiedForDependents(ticket),
        followUps: ticket.verified?.revision === ticket.revision ? ticket.verified.followUps : null
      })),
      runs: runs.length,
      tokens: runs.reduce((sum, run) => sum + runTokens(run), 0),
      minutes: Math.round((clock() - Date.parse(state.startedAt)) / 60000)
    };
  }

  function check(projectId) {
    const state = read(projectId);
    if (state?.status !== 'running') return;
    const titled = ticketId => {
      try {
        return store.get('tickets', ticketId).title;
      } catch {
        return 'A ticket';
      }
    };
    const jobs = state.ticketIds.map(ticketId => ({ ticketId, job: latestJob(ticketId) }));
    const held = jobs.filter(({ job }) => job && ['paused', 'awaiting_approval'].includes(job.status));
    // A confirmed local failure in a current separate copy can be parked. Shared,
    // unknown or interrupted failures still stop everything. Anything else that needs the owner
    // (or waits on something outside Peyton) is skipped while other work runs.
    const failed = held.find(({ ticketId, job }) => {
      if (job.waitingOn !== 'failure') return false;
      try {
        return (
          job.pauseRequested ||
          !containedFailure(
            store.get('runs', job.activeRunId),
            store.get('tickets', ticketId),
            store.get('projects', projectId)
          )
        );
      } catch {
        return true;
      }
    });
    if (failed) return stop(projectId, `${titled(failed.ticketId)} failed. ${failed.job.reason}`);
    const used = report(state);
    if (used.minutes >= state.limits.maxMinutes)
      return stop(projectId, `The ${state.limits.maxMinutes}-minute time cap was reached.`);
    if (used.tokens >= state.limits.maxTokens)
      return stop(projectId, `The ${state.limits.maxTokens.toLocaleString('en')}-token cap was reached.`);
    const project = store.get('projects', projectId),
      tickets = store.all('tickets');
    const byId = new Map(tickets.map(ticket => [ticket.id, ticket]));
    const live = jobs.filter(({ job }) => job && !terminalJobs.includes(job.status));
    const blocked = live.filter(({ job }) => job.status === 'blocked');
    const missing = ticketId =>
      byId.has(ticketId)
        ? dispatchBlockers(byId.get(ticketId), tickets, project)
        : [{ title: 'the ticket itself (it is in Trash)' }];
    // Held back because another ticket has unfinished work in the same folder.
    const folderHeld = ({ job }) => job.folderWait && byId.has(job.folderWait) && midGate(byId.get(job.folderWait));
    const ready = blocked.filter(item => !folderHeld(item) && !missing(item.ticketId).length);
    const waiting = [
      ...held.map(({ ticketId, job }) => ({
        ticketId,
        title: titled(ticketId),
        on: job.waitingOn === 'external' ? 'external' : 'owner',
        reason: job.reason
      })),
      ...blocked
        .filter(item => !ready.includes(item))
        .map(item =>
          folderHeld(item)
            ? { ticketId: item.ticketId, title: titled(item.ticketId), on: 'prerequisite', reason: item.job.reason }
            : {
                ticketId: item.ticketId,
                title: titled(item.ticketId),
                on: 'prerequisite',
                reason: `Waiting for ${missing(item.ticketId)
                  .map(other => other.title)
                  .join(', ')}.`
              }
        )
    ];
    if (JSON.stringify(waiting) !== JSON.stringify(state.waiting ?? [])) write(projectId, { waiting });
    if (live.some(({ job }) => ['queued', 'running'].includes(job.status))) return;
    // A blocked entry whose prerequisites were just verified waits for the next queue pass.
    if (ready.length) {
      queue.kick();
      return;
    }
    if (waiting.length) {
      const unverified = state.ticketIds
        .map(key => byId.get(key))
        .filter(ticket => ticket?.status === 'review' && !verifiedForDependents(ticket));
      return stop(
        projectId,
        `Nothing else can run until you act. ${waiting.map(item => `${item.title}: ${item.reason}`).join(' ')}` +
          (unverified.length
            ? ` Peyton could not verify ${unverified.map(t => t.title).join(', ')}; review and accept it to unblock its dependants.`
            : ''),
        'waiting'
      );
    }
    const finished = write(projectId, { status: 'finished', finishedAt: now(), report: used });
    const verified = used.tickets.filter(ticket => ticket.verified).length;
    notify({
      key: `autopilot:${state.runId}:finished`,
      workspace: project.workspace,
      kind: 'complete',
      title: 'Project autopilot finished',
      message: `${project.name}: ${verified} of ${used.tickets.length} tickets verified by Peyton and ready for your review, in ${used.minutes} min and ${used.tokens.toLocaleString('en')} tokens.`
    });
    return finished;
  }
  // Autopilot stopped only because nothing could run until the owner acted, and the owner has now approved a
  // decision that re-queued one of the tickets it was waiting on: carry on with the same caps (Gmail L48).
  function resumeAfterOwner(projectId, ticketId) {
    const state = read(projectId);
    if (
      state?.status !== 'stopped' ||
      state.stopKind !== 'waiting' ||
      !(state.waiting ?? []).some(item => item.ticketId === ticketId)
    )
      return null;
    try {
      // Waiting for an answer does not renew the time/token allowance. An
      // explicit Start remains the only way to authorize a fresh mission.
      if (!missionBudgetAllows(state, store.all('runs'), clock())) return null;
      for (const key of state.ticketIds) {
        const job = queue.current(key);
        if (
          job?.autopilotPaused &&
          job.status === 'paused' &&
          !job.manualPause &&
          planUnchanged(job, store.get('tickets', key), store.get('projects', projectId))
        )
          queue.action(job.id, 'resume').catch(() => {});
      }
      const resumed = write(projectId, {
        status: 'running',
        stopKind: null,
        stopReason: '',
        stoppedAt: null,
        waiting: []
      });
      kick();
      return resumed;
    } catch (error) {
      console.error('Autopilot:', error.message);
      return null;
    }
  }
  // An accepted prerequisite may itself be outside this mission (already in Review at Start).
  function afterAcceptance(ticket) {
    const state = read(ticket.projectId);
    if (state?.status !== 'stopped' || state.stopKind !== 'waiting' || queue.preferences().paused) return;
    const project = store.get('projects', ticket.projectId);
    if (autonomyLevel(project) !== 'L3') return;
    const tickets = projectTickets(project.id);
    for (const wait of state.waiting ?? []) {
      if (wait.on !== 'prerequisite' || !state.ticketIds.includes(wait.ticketId)) continue;
      const child = tickets.find(t => t.id === wait.ticketId);
      const job = queue.current(wait.ticketId);
      if (
        !child?.dependencies?.includes(ticket.id) ||
        dispatchBlockers(child, tickets, project).length ||
        job?.status !== 'paused' ||
        !job.autopilotPaused ||
        job.manualPause ||
        job.mode !== 'continue' ||
        !planUnchanged(job, child, project)
      )
        continue;
      return resumeAfterOwner(project.id, child.id);
    }
  }
  function checkAll() {
    for (const state of store.all('local_settings').filter(item => item.id.startsWith('autopilot:')))
      if (state.status === 'running') check(state.projectId);
  }
  function kick() {
    if (scheduled || closed) return;
    scheduled = true;
    setImmediate(() => {
      scheduled = false;
      if (closed) return;
      try {
        checkAll();
      } catch (error) {
        console.error('Autopilot:', error.message);
      }
    });
  }
  return {
    start,
    stop,
    status: projectId => read(projectId),
    resumeAfterOwner,
    afterAcceptance,
    check,
    kick,
    close: () => {
      closed = true;
    }
  };
}
