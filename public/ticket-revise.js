import { html } from './html.js';
import { riskFirstField } from './risk-first.js';

// "Revise this ticket": the owner replaces a started ticket with a revised
// version of itself. Same ticket, dependencies and history; the previous
// version stays in Baseline & revision history and the phases start again.
/** The button for the ticket's actions menu, or '' when revising does not apply. */
export function reviseButton(ticket) {
  return ticket.baseline && ticket.status !== 'done'
    ? html`<button type="button" class="text-button" data-action="ticket-revise" data-id="${ticket.id}">Revise this ticket</button>`.toString()
    : '';
}

export function createTicketRevise({ state, api, refresh, notify, openDialog, ticketDialog }) {
  async function handleAction(action, key) {
    if (action !== 'ticket-revise') return false;
    const ticket = state.data.tickets.find(t => t.id === key);
    if (!ticket) return true;
    openDialog(
      'ticket-revise',
      key,
      'Revise this ticket',
      html`<form id="ticket-revise-form" action="/api/tickets/${key}/revise" method="post">
        <p>Replace this ticket's scope with a corrected version. It keeps its place, dependencies, decisions and run history; the current version is saved in its revision history. All phases start again, open queue entries are cancelled, and Peyton starts nothing until you do.</p>
        <div class="field"><label for="revise-title">Title *</label><input id="revise-title" name="title" required maxlength="200" value="${ticket.title}"></div>
        <div class="field"><label for="revise-requirements">Requirements</label><textarea id="revise-requirements" name="requirements" rows="5" maxlength="20000">${ticket.requirements}</textarea></div>
        <div class="field"><label for="revise-acceptance">Acceptance criteria</label><textarea id="revise-acceptance" name="acceptance" rows="4" maxlength="20000">${ticket.acceptance}</textarea></div>
        ${riskFirstField(ticket, 'revise')}
        <div class="field"><label for="revise-phases">Phases · one per line</label><textarea id="revise-phases" name="phases" maxlength="800">${ticket.phases.map(p => p.name).join('\n')}</textarea><p class="hint">Phases that keep their name keep their saved worker.</p></div>
        <div class="field"><label for="revise-reason">Why (optional, shown to the next run)</label><textarea id="revise-reason" name="reason" rows="2" maxlength="4000"></textarea></div>
        <button class="button primary" type="submit">Save revised ticket</button>
      </form>`.toString()
    );
    state.dialog.expectedUpdatedAt = ticket.updatedAt;
    return true;
  }

  async function handleSubmit(form, values, dialog) {
    if (form.id !== 'ticket-revise-form') return false;
    await api(`/api/tickets/${dialog.key}/revise`, { ...values, expectedUpdatedAt: dialog.expectedUpdatedAt });
    await refresh();
    ticketDialog(dialog.key);
    notify('Ticket revised. The previous version is in its revision history; start the new version when ready.');
    return true;
  }

  return { handleAction, handleSubmit };
}
