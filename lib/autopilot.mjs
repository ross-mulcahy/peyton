import { autonomyLevel, verifiedForDependents, dispatchBlockers } from './autonomy.mjs';
import { normalizedUsage } from './ai-usage.mjs';
import { id, now, fail } from './store.mjs';

// L3 · Project autopilot. Once the owner has agreed the tickets (imported a
// scoping run, or pressed Start), Peyton queues every open ticket in
// dependency order and lets the ordinary queue run them. Verified tickets
// unblock their dependants (L2 rules). The first time any ticket needs the
// owner, or a time or token cap is reached, Peyton pauses the whole project
// and says why. When nothing is left to run it writes a report for the owner's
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
      if (job && ['paused', 'awaiting_approval'].includes(job.status) && job.autopilotPaused)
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
  function stop(projectId, reason = 'Stopped by you.') {
    const state = read(projectId);
    if (state?.status !== 'running') throw fail('Project autopilot is not running.', 409);
    haltProject(state);
    const stopped = write(projectId, { status: 'stopped', stopReason: reason, stoppedAt: now() });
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
    const waiting = jobs.find(({ job }) => job && ['paused', 'awaiting_approval'].includes(job.status));
    if (waiting) return stop(projectId, `${titled(waiting.ticketId)} needs you. ${waiting.job.reason}`);
    const used = report(state);
    if (used.minutes >= state.limits.maxMinutes)
      return stop(projectId, `The ${state.limits.maxMinutes}-minute time cap was reached.`);
    if (used.tokens >= state.limits.maxTokens)
      return stop(projectId, `The ${state.limits.maxTokens.toLocaleString('en')}-token cap was reached.`);
    const live = jobs.filter(({ job }) => job && !terminalJobs.includes(job.status));
    if (live.some(({ job }) => ['queued', 'running'].includes(job.status))) return;
    if (live.length) {
      // A blocked entry whose prerequisites were just verified waits for the next queue pass.
      const project = store.get('projects', projectId),
        tickets = store.all('tickets');
      if (live.some(({ ticketId }) => !dispatchBlockers(store.get('tickets', ticketId), tickets, project).length)) {
        queue.kick();
        return;
      }
      const unverified = state.ticketIds
        .map(key => store.get('tickets', key))
        .filter(ticket => ticket.status === 'review' && !verifiedForDependents(ticket));
      return stop(
        projectId,
        unverified.length
          ? `Dependent tickets are waiting on work Peyton could not verify: ${unverified.map(t => t.title).join(', ')}. Review and accept it to continue.`
          : 'Remaining tickets are waiting on prerequisites outside this autopilot run.'
      );
    }
    const finished = write(projectId, { status: 'finished', finishedAt: now(), report: used });
    const project = store.get('projects', projectId);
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
  function checkAll() {
    for (const state of store.all('local_settings').filter(item => item.id.startsWith('autopilot:')))
      if (state.status === 'running') check(state.projectId);
  }
  function kick() {
    if (scheduled || closed) return;
    scheduled = true;
    setImmediate(() => {
      scheduled = false;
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
    check,
    kick,
    close: () => {
      closed = true;
    }
  };
}
