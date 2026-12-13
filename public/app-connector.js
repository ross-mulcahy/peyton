import { html } from './html.js';
const messages = {
  queued: 'Peyton will connect the validated app and run the approved check.',
  connecting: 'Peyton is connecting the approved app. No Start or requeue is needed.',
  'needs-sign-in':
    'Sign in in the Peyton Mail window opened for this check. Peyton will continue automatically when it is ready.',
  ready: 'The app is ready. Peyton will run the check when the current work finishes.',
  running: 'Peyton is running the approved app check.',
  passed: 'The approved app check passed. Peyton can continue the saved ticket plan.',
  failed: 'The app check stopped. Review the saved result before authorizing another operation.',
  unavailable: 'The app connection is unavailable. Review the saved blocker.'
};
export function appConnectorMarkup(ticket, data) {
  const project = data.projects.find(project => project.id === ticket.projectId);
  if (ticket.status === 'done' || project?.signing?.bundle !== 'build/Peyton Mail.app') return '';
  if (ticket.appConnector)
    return String(
      html`<p role="status">${messages[ticket.appConnector.status] ?? 'App check pending.'}</p>${ticket.appConnector.detail ? html`<p class="hint">${ticket.appConnector.detail}</p>` : ''}`
    );
  if (ticket.executionBlocker?.owner !== 'peyton') return '';
  if (ticket.appCheckAccess?.state === 'adapter-blocked') return String(html`<p>${ticket.appCheckAccess.detail}</p>`);
  if (ticket.appCheckAccess?.state === 'approved')
    return String(
      html`<p>Access is already approved. Peyton will use the saved permission when the queue permits; no new approval is needed.</p>`
    );
  return String(
    html`<p>Peyton can check one test attachment through this project’s signed app. Review the exact access before enabling it.</p><button class="button" type="button" data-action="app-connector-preview" data-id="${ticket.id}">Review scoped app check</button>`
  );
}
export function createAppConnectorUI({ api, openDialog, refresh, ticketDialog, notify }) {
  return {
    async handleAction(action, key) {
      if (action !== 'app-connector-preview') return false;
      const preview = await api(`/api/tickets/${key}/app-connector/preview`, undefined, 'GET');
      openDialog(
        'app-connector',
        key,
        'Allow one test attachment check',
        String(
          html`<form id="app-connector-form"><input type="hidden" name="signature" value="${preview.signature}"><p>Peyton will open the approved signed app and:</p><ul><li>Use one already-read Inbox message starting with <strong>[Peyton test]</strong>.</li><li>Save one attachment, at most 25 MB, inside this ticket’s <code>build/peyton-checks</code> folder.</li><li>Preserve read flags, labels and stars. No sending, deletion, mailbox changes or unrelated message reads.</li><li>Use the project’s current validated signed build. Rebuilds need fresh checks, not another grant.</li></ul><p>One operation only; an uncertain download will not repeat automatically. Sign-in, credentials and private contents stay in the app.</p><details><summary>Full scope & privacy limits</summary><p>${preview.permission.limits}</p></details><p class="hint">Validated app: ${preview.build.version} · Build ${preview.build.build}. This approval replaces only an outstanding attachment permission proposal. It does not accept the ticket.</p><div class="actions"><button class="button" type="button" data-action="ticket" data-id="${key}" autofocus>Go back</button><button class="button primary" type="submit">Allow check & continue automatically</button></div></form>`
        )
      );
      return true;
    },
    async handleSubmit(form, values, dialog) {
      if (form.id !== 'app-connector-form') return false;
      await api(`/api/tickets/${dialog.key}/app-connector`, { approve: true, signature: values.signature });
      await refresh();
      ticketDialog(dialog.key);
      notify('Scope saved. Peyton will connect the app and continue automatically.');
      return true;
    }
  };
}
