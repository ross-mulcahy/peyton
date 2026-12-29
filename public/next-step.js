// One plain answer to "what happens next on this ticket, and is it me?".
// Pure functions over the /api/state snapshot, shared by the browser UI and the
// server (Ask Peyton builds its summary from the same answers).
import { ticketStatusSummary, ticketNeedsAttention, primaryAction } from './ui-state.js';
import { pendingOwnerFile } from './owner-file.js';
export { plainReason } from './plain-reason.js';

const openTicket = ticket => ticket && ticket.status !== 'done' && !ticket.deletedAt;

/** Open tickets that wait on this one, directly or through other tickets. */
export function unblockedBy(ticket, tickets = []) {
  const found = new Set(),
    pending = [ticket.id];
  while (pending.length) {
    const id = pending.pop();
    for (const other of tickets)
      if (openTicket(other) && !found.has(other.id) && other.id !== ticket.id && other.dependencies?.includes(id)) {
        found.add(other.id);
        pending.push(other.id);
      }
  }
  return [...found];
}

const ownerKind = owner =>
  owner === 'You'
    ? 'you'
    : owner === 'Nobody'
      ? 'nobody'
      : /^Peyton/.test(owner ?? '')
        ? 'peyton'
        : /prerequisite/i.test(owner ?? '')
          ? 'ticket'
          : 'you';

/**
 * The single next step for a ticket.
 * @returns {{ owner: 'you'|'peyton'|'ticket'|'nobody', status: string, headline: string, next: string,
 *   detail: string, unblocks: string[], action: { key: string, label: string },
 *   ownerFile: { path: string, name: string, reviewId: string } | null, needsYou: boolean }}
 */
export function nextStep(ticket, data) {
  const summary = ticketStatusSummary(ticket, data),
    owner = ownerKind(summary.owner),
    action = primaryAction(ticket, data),
    unblocks = ticket.status === 'done' ? [] : unblockedBy(ticket, data.tickets ?? []);
  const job = action.key === 'queue' && data.queue?.find(j => j.ticketId === ticket.id && j.status === 'paused');
  const held = Boolean(
    job?.autopilotPaused &&
    !job.manualPause &&
    !job.waitingOn &&
    job.reason?.startsWith('Project autopilot stopped.') &&
    data.autopilot?.some(m => m.projectId === ticket.projectId && m.status === 'stopped')
  );
  const notStarted = owner === 'you' && /^Not started/.test(summary.headline);
  const peytonStatus = summary.running
    ? 'Peyton is working'
    : summary.activity === 'blocked'
      ? 'Blocked on Peyton'
      : summary.activity === 'queued'
        ? 'Queued for Peyton'
        : 'Waiting for Peyton';
  const status = held
    ? 'Mission paused'
    : ticket.status === 'done'
      ? 'Done'
      : owner === 'ticket'
        ? 'Waiting on another ticket'
        : summary.activity === 'paused'
          ? 'Paused'
          : owner === 'peyton'
            ? peytonStatus
            : ticket.status === 'review' && owner === 'you'
              ? 'Ready for your review'
              : notStarted
                ? 'Not started'
                : 'Needs you';
  return {
    owner,
    status,
    ...(summary.technicalHold && { technicalHold: true }),
    ...(summary.observationPending && { observationPending: true }),
    headline: summary.headline,
    next: summary.next,
    detail: summary.detail ?? '',
    unblocks,
    action: { key: action.key, label: action.label },
    ownerFile: pendingOwnerFile(ticket),
    needsYou: owner === 'you' && !held && !job?.manualPause && !notStarted && ticketNeedsAttention(ticket, data)
  };
}

// A verified step in a submitted goal is internal delivery work. Keep
// genuine questions, approvals and explicit holds accessible throughout.
export function managedReview(ticket, data) {
  return (
    ticket.status === 'review' &&
    ticket.verified?.tree &&
    ticket.verified.revision === ticket.revision &&
    !ticket.condition &&
    !ticket.questions?.some(q => !q.answer) &&
    data.objectives?.some(
      row =>
        row.id === ticket.objectiveId &&
        row.projectId === ticket.projectId &&
        row.workspace === ticket.workspace &&
        row.ticketIds?.includes(ticket.id) &&
        (row.status === 'building' || (row.proof?.length && ['delivered', 'withdrawn'].includes(row.status)))
    )
  );
}
const priorityRank = { high: 0, medium: 1, low: 2 };

/**
 * Every step only the owner can take, most unblocking first.
 * @param {any} data
 * @param {{ workspace?: string, projectId?: string }} [scope]
 */
export function todoList(data, { workspace, projectId } = {}) {
  return (data.tickets ?? [])
    .filter(
      ticket =>
        !ticket.goalRunId &&
        openTicket(ticket) &&
        (!workspace || ticket.workspace === workspace) &&
        (!projectId || ticket.projectId === projectId)
    )
    .map(ticket => {
      const step = nextStep(ticket, data);
      return { ticket, step, kind: attentionKind(ticket, step, data) };
    })
    .filter(row => row.step.needsYou && !(row.kind === 'Deliverable reviews' && managedReview(row.ticket, data)))
    .sort(
      (a, b) =>
        b.step.unblocks.length - a.step.unblocks.length ||
        Number(b.ticket.status === 'review') - Number(a.ticket.status === 'review') ||
        (priorityRank[a.ticket.priority] ?? 9) - (priorityRank[b.ticket.priority] ?? 9) ||
        String(a.ticket.createdAt ?? '').localeCompare(String(b.ticket.createdAt ?? ''))
    );
}

// Use the actionable step first. A question on a paused job still needs an answer.
export function attentionKind(ticket, step, data) {
  const job = data.queue?.find(j => j.ticketId === ticket.id && !['completed', 'cancelled'].includes(j.status));
  if (step.action.key === 'review') return 'Deliverable reviews';
  if (step.action.key === 'questions') {
    if (ticket.questions.some(q => !q.answer)) return 'Questions';
    if (ticket.decisionReviews?.at(-1)?.status === 'ready') return 'Approvals';
    return 'Technical issues';
  }
  if (step.action.key === 'live' || step.action.key === 'app-connector') return 'Live checks';
  if (job?.manualPause) return 'Paused by you';
  if (job?.status === 'awaiting_approval' || (step.action.key === 'queue' && job?.waitingOn === 'owner'))
    return 'Approvals';
  return 'Technical issues';
}

export const isDecision = kind => ['Questions', 'Approvals', 'Live checks'].includes(kind);
