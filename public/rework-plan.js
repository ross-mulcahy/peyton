import { html } from './html.js';

// What the next build will change after the owner requests changes: the
// feedback restated as a checklist, the phases that rerun, who does the work
// and where the rework stands. Once the rework is back for review it shows the
// same checklist beside what Build reported.

const providers = { codex: 'Codex', deepseek: 'DeepSeek', openrouter: 'OpenRouter' };

/** Split owner feedback into separate change items: one per line or list item, else one per sentence. */
export function feedbackItems(feedback) {
  const lines = String(feedback ?? '')
    .split(/\r?\n/)
    .map(line => line.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '').trim())
    .filter(Boolean);
  const items =
    lines.length === 1
      ? lines[0]
          .split(/(?<=[.!?])\s+(?=[A-Z0-9"'“‘])/)
          .map(s => s.trim())
          .filter(Boolean)
      : lines;
  return items.length > 12 ? [...items.slice(0, 11), items.slice(11).join(' ')] : items;
}

/**
 * The rework plan for a ticket's latest change request, or null when there is none to show.
 * @param {any} ticket
 * @param {{ runs?: any[], queue?: any[], queueSettings?: { paused?: boolean } }} data
 */
export function reworkPlan(ticket, data) {
  const review = ticket?.reviews?.at(-1);
  if (!review || review.decision !== 'request_changes' || ticket.status === 'done') return null;
  const index = ticket.phases.findIndex(p => p.id === review.phaseId);
  if (index < 0) return null;
  const phase = ticket.phases[index],
    rerun = ticket.phases.slice(index);
  const builds = (data.runs ?? []).filter(
    r => r.ticketId === ticket.id && r.type === 'execute' && r.phaseId === phase.id && (r.startedAt ?? '') >= review.at
  );
  const running = builds.find(r => r.status === 'running'),
    finished = builds.filter(r => r.status === 'succeeded').at(-1);
  const job = (data.queue ?? []).find(j => j.id === review.restartQueueId);
  const provider = phase.assignment?.provider ?? ticket.provider;
  const worker =
    provider === 'manual' || !provider
      ? 'You (this phase is assigned for manual work)'
      : [providers[provider] ?? provider, phase.assignment?.model].filter(Boolean).join(' · ');
  const stage =
    ticket.status === 'review' && rerun.every(p => p.status === 'completed')
      ? 'ready'
      : running
        ? 'running'
        : finished && phase.status === 'completed'
          ? 'continuing'
          : job && !['completed', 'cancelled'].includes(job.status)
            ? job.status === 'queued' || job.status === 'blocked'
              ? 'queued'
              : 'paused'
            : 'waiting';
  return {
    reviewId: review.id,
    at: review.at,
    items: feedbackItems(review.feedback),
    screenshots: review.screenshotIds?.length ?? 0,
    phase: phase.name,
    rerun: rerun.map(p => p.name),
    worker,
    stage,
    reason: stage === 'paused' ? job.reason : '',
    dispatchPaused: stage === 'queued' && Boolean(data.queueSettings?.paused),
    report: stage === 'ready' || stage === 'continuing' ? (finished?.result?.summary ?? '') : ''
  };
}

const stageText = plan =>
  ({
    queued: plan.dispatchPaused
      ? `Queued, but queue dispatch is paused. ${plan.phase} starts once you resume it on the Queue page.`
      : `Queued. ${plan.phase} starts when the queue reaches this ticket.`,
    running: `${plan.phase} is running now.`,
    continuing: `${plan.phase} is done. ${plan.rerun.slice(1).join(' → ') || 'Review'} is next.`,
    paused: `Paused: ${plan.reason || 'see Queue & spending below.'}`,
    waiting: `${plan.phase} has not started. Use the button below to start it.`,
    ready: 'The rework is back for your review.'
  })[plan.stage];

/** @param {ReturnType<typeof reworkPlan>} plan */
export function reworkPlanMarkup(plan) {
  if (!plan) return '';
  const done = plan.stage === 'ready';
  return html`<h2>${done ? 'Your feedback and what changed' : 'Next build: what will change'}</h2>
    <p>${done ? 'You asked for these changes' : `Peyton reopens ${plan.phase} and reruns ${plan.rerun.join(' → ')} to make these changes`}${plan.screenshots ? ` (with ${plan.screenshots} screenshot${plan.screenshots === 1 ? '' : 's'})` : ''}:</p>
    <ol class="rework-items">${plan.items.map(item => html`<li>${item}</li>`)}</ol>
    ${
      done
        ? plan.report && html`<p><strong>What ${plan.phase} reported:</strong></p><p class="prewrap">${plan.report}</p>`
        : html`<p class="hint">Everything else in the requirements and acceptance criteria stays as it is. Worker: ${plan.worker}. It reads your feedback as a ticket note alongside the requirements.</p>`
    }
    <p role="status"><strong>${done ? 'Next' : 'Status'}:</strong> ${done ? 'Check each item above in the deliverables, then accept or request changes again.' : stageText(plan)}</p>`.toString();
}
