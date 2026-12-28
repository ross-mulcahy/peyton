import { providerName } from './provider-display.js';
import { replanMarkup } from './mission-insights.js';
import { html } from './html.js';
import {
  indirectEvidence,
  indirectEvidenceText,
  observedText,
  unobservedValues,
  unobservedValuesText
} from './acceptance-evidence.js';

// Ticket guidance panel: why a ticket is struggling, and actions the owner applies with one click. Peyton prepares
// guidance by itself when a ticket keeps failing, or when the owner asks; it never applies an action by itself.

const kindLabel = {
  split: 'Split the ticket',
  sharpen: 'Sharpen the acceptance criteria',
  ask_samples: 'Ask you for samples'
};
const applyLabel = {
  split: count => `Apply · create ${count - 1} ticket${count === 2 ? '' : 's'} and revise this one`,
  sharpen: () => 'Apply · replace the acceptance criteria',
  ask_samples: count => `Apply · add ${count} question${count === 1 ? '' : 's'} to this ticket`
};
const money = usd => (usd >= 0.01 ? `$${usd.toFixed(2)}` : usd > 0 ? '< $0.01' : '$0');

const key = (ticket, guidance, index) => `${ticket.id}|${guidance.id}|${index}`;

function actionBody(action) {
  if (action.kind === 'split')
    return html`<ol class="guidance-parts">${action.tickets.map(
      (part, i) =>
        html`<li><strong>${part.title}</strong>${i === 0 ? ' · replaces this ticket (history kept)' : ' · new ticket'}${part.after.length ? html` · after ${part.after.map(n => `part ${n + 1}`).join(', ')}` : ''}<details><summary>Requirements and acceptance</summary><p class="prewrap">${part.requirements}</p><p><strong>Acceptance</strong></p><p class="prewrap">${part.acceptance}</p><p class="hint">Phases: ${part.phases.join(' → ')}</p></details></li>`
    )}</ol>`;
  if (action.kind === 'sharpen')
    return html`<details open><summary>New acceptance criteria</summary><p class="prewrap">${action.acceptance}</p></details>${action.requirements && html`<details><summary>Revised requirements</summary><p class="prewrap">${action.requirements}</p></details>`}`;
  return html`<ul>${action.questions.map(q => html`<li>${q}</li>`)}</ul>`;
}

/**
 * @param {any} ticket
 * @param {{ runs?: any[], tickets?: any[] }} data
 */
export function guidanceMarkup(ticket, data) {
  const plan =
    (ticket?.guidance?.status !== 'dismissed' &&
      ticket?.guidance?.revision === ticket?.revision &&
      ticket?.guidance?.replan) ||
    ticket?.replans?.findLast(p => p.revision === ticket.revision);
  return String(ticket?.status !== 'done' ? replanMarkup(plan) : '') + guidanceContent(ticket, data);
}
function guidanceContent(ticket, data) {
  const guidance = ticket?.guidance;
  if (!guidance || guidance.status === 'dismissed') {
    // No AI call: plain notices when an on-screen criterion could pass on configuration alone, or a criterion
    // expects an exact value nobody has observed. Get guidance proposes the sharpened criteria to apply.
    const open = ticket && ticket.status !== 'done';
    const gaps = open ? indirectEvidence(ticket) : [];
    const pins = open ? unobservedValues(ticket, observedText(ticket, data?.runs)) : [];
    return gaps.length || pins.length
      ? html`<h2>Check how this will be verified</h2>${gaps.length > 0 && html`<p>${indirectEvidenceText(gaps)}</p>`}${pins.length > 0 && html`<p>${unobservedValuesText(pins)}</p>`}<div class="actions"><button class="button" type="button" data-action="guidance-ask" data-id="${ticket.id}">Get guidance</button></div>`.toString()
      : '';
  }
  if (ticket.status === 'done') return '';
  const run = (data.runs ?? []).find(r => r.id === guidance.runId);
  const signals = guidance.signals?.length
    ? html`<ul class="guidance-signals">${guidance.signals.map(s => html`<li>${s.text}</li>`)}</ul>`
    : '';
  const askAgain = label =>
    html`<button class="button" type="button" data-action="guidance-ask" data-id="${ticket.id}">${label}</button>`;
  const heading = html`<h2>${guidance.requestedBy === 'peyton' ? 'This ticket is struggling' : 'Ticket guidance'}</h2>`;
  if (guidance.status === 'requested' || guidance.status === 'running')
    return html`${heading}${signals}<p role="status">${
      guidance.status === 'running'
        ? 'Peyton is reading this ticket’s history to work out why it keeps failing. One small AI call.'
        : 'Peyton will diagnose this ticket as soon as the current work finishes. One small AI call.'
    }</p>`.toString();
  if (guidance.status === 'unavailable' || guidance.status === 'failed')
    return html`${heading}${signals}<p class="notice">${guidance.status === 'unavailable' ? 'Guidance could not start: ' : 'Guidance failed: '}${guidance.error}</p><div class="actions">${askAgain('Try again')}</div>`.toString();
  if (guidance.status === 'stale')
    return html`${heading}<p>The ticket changed while Peyton was writing guidance, so it may no longer fit.</p><div class="actions">${askAgain('Get fresh guidance')}</div>`.toString();
  const proposal = guidance.proposal;
  if (!proposal) return '';
  const applied = new Map((guidance.applied ?? []).map(receipt => [receipt.index, receipt]));
  const open = guidance.status === 'ready';
  const ticketLink = id =>
    html`<button class="text-button" type="button" data-action="ticket" data-id="${id}">${(data.tickets ?? []).find(t => t.id === id)?.title ?? 'Ticket in Trash'}</button>`;
  return html`${heading}${signals}
    <p><strong>Why:</strong> ${proposal.diagnosis}</p>
    ${proposal.causes.length > 0 && html`<details><summary>Causes and evidence (${proposal.causes.length})</summary><ul>${proposal.causes.map(c => html`<li><strong>${c.cause}</strong>${c.evidence && html`<br><span class="hint">${c.evidence}</span>`}</li>`)}</ul></details>`}
    <h3>What you can do</h3>
    ${proposal.actions.map((action, index) => {
      const receipt = applied.get(index);
      return html`<article class="panel guidance-action"><h4>${index + 1}. ${action.title}</h4><p class="hint">${kindLabel[action.kind]}</p><p>${action.why}</p>${actionBody(action)}${
        receipt
          ? html`<p role="status"><strong>Applied.</strong>${receipt.createdTicketIds?.length ? html` Created: ${receipt.createdTicketIds.map(ticketLink)}` : ''}</p>`
          : open &&
            html`<div class="actions"><button class="button primary" type="button" data-action="guidance-apply" data-id="${key(ticket, guidance, index)}">${applyLabel[action.kind](action.tickets?.length ?? action.questions?.length ?? 0)}</button></div>`
      }</article>`;
    })}
    <p class="hint">Nothing changes until you click Apply. Peyton never applies guidance by itself, at any autonomy level.${run ? ` ${run.provider === 'codex' ? 'Prepared by read-only Codex' : `Prepared by ${providerName(run.provider)}`}${run.billing ? `, ${money(run.billing.accountedUsd ?? 0)} from the ticket's automatic review allowance` : ''}.` : ''}</p>
    <div class="actions">${run && html`<button class="text-button" type="button" data-action="run" data-id="${run.id}">View guidance run</button>`}${open ? html`<button class="text-button" type="button" data-action="guidance-dismiss" data-id="${ticket.id}|${guidance.id}">Dismiss guidance</button>` : askAgain('Get fresh guidance')}</div>`.toString();
}
