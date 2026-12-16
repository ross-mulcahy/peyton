import { nextStep, todoList } from './next-step.js';
import { verifiedByPeyton } from './ui-state.js';

// Shared by Home and scheduled briefings. Keep execution history distinct from current acceptance.
export function delivery(data, workspace, since, projectId = '') {
  const projects = data.projects.filter(
    p => p.workspace === workspace && (!projectId || p.id === projectId) && !p.deletedAt
  );
  const scope = new Set(projects.map(p => p.id));
  const tickets = data.tickets.filter(t => scope.has(t.projectId) && t.workspace === workspace && !t.deletedAt);
  const byId = new Map(tickets.map(t => [t.id, t]));
  const runs = data.runs.filter(r => scope.has(r.projectId) && !r.deletedAt && (!r.ticketId || byId.has(r.ticketId)));
  const scoped = { ...data, tickets, projects, runs };
  const todo = todoList(scoped, { workspace });
  const reviews = tickets.filter(t => t.status === 'review');
  const held = new Set();
  const decisions = todo.filter(({ ticket, step }) => {
    if (step.action.key === 'review') return false;
    const job = data.queue?.find(j => j.ticketId === ticket.id && !['completed', 'cancelled'].includes(j.status));
    const mission = data.autopilot?.find(m => m.projectId === ticket.projectId);
    if (
      step.action.key === 'queue' &&
      job?.status === 'paused' &&
      !job.manualPause &&
      job.autopilotPaused &&
      mission?.status === 'stopped' &&
      !job.waitingOn &&
      job.reason?.startsWith('Project autopilot stopped.')
    ) {
      held.add(ticket.id);
      return false;
    }
    return true;
  });
  const events = [];
  for (const ticket of tickets)
    for (const review of ticket.reviews ?? []) {
      if (review.decision === 'accept' && review.at > since)
        events.push({ at: review.at, ticket, label: 'You accepted', detail: 'Revision ' + review.revision });
    }
  for (const run of runs) {
    if (!run.endedAt || run.endedAt <= since || run.status !== 'succeeded') continue;
    const label =
      run.type === 'verification' && run.report?.passed
        ? 'Checks passed'
        : run.type === 'execute' && run.result?.outcome === 'completed'
          ? 'Worker reported · ' + run.phaseName
          : run.type === 'review' && run.review?.verdict === 'approve'
            ? 'Independent review passed'
            : run.type === 'scope'
              ? 'Plan prepared'
              : '';
    if (label)
      events.push({
        at: run.endedAt,
        ticket: byId.get(run.ticketId),
        run,
        label,
        detail: run.result?.summary?.slice(0, 240)
      });
  }
  events.sort((a, b) => b.at.localeCompare(a.at));
  const progress = projects.map(project => {
    const items = tickets.filter(t => t.projectId === project.id);
    const open = items.filter(t => t.status !== 'done');
    const steps = open.map(ticket => ({ ticket, step: nextStep(ticket, scoped) }));
    const mission = data.autopilot?.find(m => m.projectId === project.id);
    const active = runs.find(r => r.projectId === project.id && r.status === 'running');
    const waiting = steps.filter(s => s.step.owner === 'ticket').length;
    const blocked = steps.filter(s => s.step.status === 'Blocked on Peyton');
    const queued = steps.filter(s => s.step.status === 'Queued for Peyton');
    return {
      project,
      total: items.length,
      accepted: items.length - open.length,
      reviews: open.filter(t => t.status === 'review').length,
      verified: open.filter(verifiedByPeyton).length,
      mission,
      held: open.filter(t => held.has(t.id)).length,
      resumed: items.reduce(
        (n, t) => n + (t.decisionReviews ?? []).filter(r => r.status === 'applied' && r.appliedBy === 'peyton').length,
        0
      ),
      active,
      waiting,
      blocked,
      queued,
      needs: decisions.filter(d => d.ticket.projectId === project.id).length
    };
  });
  return { events, reviews, decisions, progress, byId, runs };
}

export function consequence(ticket, step, data) {
  const job = data.queue?.find(j => j.ticketId === ticket.id && !['completed', 'cancelled'].includes(j.status));
  const next = ticket.phases.find(p => p.status !== 'completed');
  const project = data.projects.find(p => p.id === ticket.projectId);
  const mission = data.autopilot?.find(m => m.projectId === ticket.projectId);
  const checks =
    job?.manualPause || data.queueSettings?.paused
      ? 'Dispatch stays paused.'
      : mission?.status === 'stopped' && mission.stopKind !== 'waiting' && mission.ticketIds?.includes(ticket.id)
        ? 'Project autopilot stays stopped until you start a new mission.'
        : !job
          ? 'No phase is queued.'
          : job.mode === 'one' || project?.autonomy === 'L0'
            ? 'You control the next start.'
            : 'If the plan and access still match, the queue can continue with ' + (next?.name ?? 'review') + '.';
  if (step.action.key === 'questions' && ticket.questions.some(q => !q.answer))
    return 'Peyton assesses your answer. ' + checks;
  if (step.action.key === 'live') return 'Confirming this build clears the live check. Final acceptance is separate.';
  if (step.action.key === 'questions') return 'Review the proposed action before it changes the plan. ' + checks;
  if (step.action.key === 'queue') return 'The queue rechecks dependencies, access and spending before work starts.';
  return checks;
}

export function currentDecisions(project) {
  const records = project.decisions ?? [];
  const replaced = new Set(records.map(r => r.supersedes));
  return records.filter(d => !replaced.has(d.id));
}
export function needsReview(record, at = Date.now()) {
  return at - Date.parse(record.createdAt) >= 90 * 86400000;
}
