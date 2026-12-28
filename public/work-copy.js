import { html } from './html.js';

// Per-ticket working copies (docs/design/ticket-workspaces.md): the project
// setting, and the ticket panel that shows the copy and offers reset and revert.
export function createWorkCopyUI({ state, api, refresh, notify, ticketDialog }) {
  function isolationField(project) {
    const value = project?.isolation === 'ticket' ? 'ticket' : 'shared';
    return html`<div class="field">
      <label for="project-isolation">Where tickets work</label>
      <select id="project-isolation" name="isolation" aria-describedby="isolation-help">
        <option value="shared" ${project?.adoption && 'disabled'} ${value === 'shared' ? 'selected' : ''}>Shared · every ticket edits the project folder</option>
        <option value="ticket" ${value === 'ticket' ? 'selected' : ''}>Separate · each ticket works in its own copy</option>
      </select>
      <label class="checkbox"><input type="checkbox" name="integration" ${project?.integration === true && 'checked'}> Require integration checks before applying separate copies</label>
      <p class="hint">Checks rebuild from tracked files on the latest project in a temporary folder. Requires a matching enabled profile with post-build checks. Excludes signing, external URLs, dependencies in node_modules and generated folders.</p>
      <p class="hint" id="isolation-help">With separate copies, a ticket builds, is checked and reviewed in its own copy beside the project folder, so a failed or stopped run never affects other tickets. Accepting a ticket applies only the files it changed to the project folder, and stops if any of them changed there in the meantime. Tickets that already started keep working where they are.</p>
    </div>`;
  }

  function ticketMarkup(ticket, project) {
    const copy = ticket.workCopy;
    if (!copy && project?.isolation !== 'ticket') return '';
    const busy = Boolean(state.data.active);
    if (!copy)
      return html`<section aria-labelledby="work-copy-heading">
        <h2 id="work-copy-heading">Working copy</h2>
        <p class="hint">This ticket gets its own copy of the project folder when its first Build starts.</p>
      </section>`;
    const accepted = ticket.status === 'done';
    return html`<section aria-labelledby="work-copy-heading">
      <h2 id="work-copy-heading">Working copy</h2>
      <p>This ticket works in its own copy: <code>${copy.path}</code>${copy.basedOn ? ' (started from a prerequisite’s copy)' : ''}.</p>
      <p class="hint">${
        copy.appliedAt
          ? `Applied to the project folder ${new Date(copy.appliedAt).toLocaleString()} (${copy.appliedFiles} file${copy.appliedFiles === 1 ? '' : 's'}).`
          : 'Nothing has been applied to the project folder yet. Accepting the ticket applies the files it changed.'
      }</p>
      <div class="toolbar">
        ${
          accepted && copy.appliedAt && copy.appliedFiles
            ? html`<button type="button" class="button" data-action="work-copy-revert" data-id="${ticket.id}" ${busy ? 'disabled' : ''}>Undo this ticket in the project folder</button>`
            : ''
        }
        ${
          !accepted
            ? html`<button type="button" class="button danger" data-action="work-copy-reset" data-id="${ticket.id}" ${busy ? 'disabled' : ''}>Reset working copy</button>`
            : ''
        }
      </div>
      ${!accepted ? html`<p class="hint">Reset throws away this ticket’s unaccepted changes and reopens its phases. The next Build starts from the current project folder.</p>` : ''}
    </section>`;
  }

  async function handleAction(action, key) {
    if (action !== 'work-copy-reset' && action !== 'work-copy-revert') return false;
    const ticket = state.data.tickets.find(t => t.id === key);
    if (!ticket) return true;
    await api(`/api/tickets/${key}/work-copy`, {
      action: action === 'work-copy-reset' ? 'reset' : 'revert',
      expectedUpdatedAt: ticket.updatedAt
    });
    await refresh();
    ticketDialog(key);
    notify(
      action === 'work-copy-reset'
        ? 'Working copy reset. The next Build starts from the project folder.'
        : 'This ticket’s files are back to how they were before it was accepted. It is waiting in Review.'
    );
    return true;
  }

  return { isolationField, ticketMarkup, handleAction };
}
