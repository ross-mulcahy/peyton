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
export function saveAsBuild(ticket, data) {
  if (ticket.appConnector || ticket.appCheckAccess?.state !== 'adapter-blocked') return null;
  const run = (data.runs ?? [])
    .filter(run => run.ticketId === ticket.id && run.revision === ticket.revision && run.type === 'verification')
    .at(-1);
  if (run?.status !== 'succeeded' || !run.report?.passed) return null;
  return (
    run.report.checks?.find(
      check => check.kind === 'native-smoke' && check.passed && check.connectorSaveAsFixturePassed
    ) ?? null
  );
}
export function appConnectorMarkup(ticket, data) {
  const project = data.projects.find(project => project.id === ticket.projectId);
  if (ticket.status === 'done' || project?.signing?.bundle !== 'build/Peyton Mail.app') return '';
  if (ticket.verificationRoute && ticket.appConnector?.status === 'passed') return '';
  if (ticket.appConnector)
    return String(
      html`<p role="status">${ticket.appConnector.status === 'passed' && ticket.appConnector.checkOnly ? 'The requested native app check passed. The stopped AI mission remains stopped.' : (messages[ticket.appConnector.status] ?? 'App check pending.')}</p>${ticket.appConnector.detail ? html`<p class="hint">${ticket.appConnector.detail}</p>` : ''}`
    );
  if (ticket.executionBlocker?.owner !== 'peyton' || localEvidenceBlock(ticket)) return '';
  if (ticket.appCheckAccess?.state === 'adapter-blocked')
    return saveAsBuild(ticket, data)
      ? String(
          html`<button class="button" type="button" data-action="app-connector-save-as-preview" data-id="${ticket.id}">Review corrected app</button>`
        )
      : '';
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
      if (!['app-connector-preview', 'app-connector-save-as-preview'].includes(action)) return false;
      const saveAs = action === 'app-connector-save-as-preview';
      const preview = await api(
        `/api/tickets/${key}/app-connector/${saveAs ? 'save-as-preview' : 'preview'}`,
        undefined,
        'GET'
      );
      if (saveAs) {
        openDialog(
          'app-connector',
          key,
          'Use the corrected app for this check',
          String(
            html`<form id="app-connector-form"><input type="hidden" name="signature" value="${preview.signature}"><input type="hidden" name="mode" value="save-as"><input type="hidden" name="checkOnly" value="${preview.checkOnly ? 'yes' : 'no'}"><p>Attachment access is already approved. The saved grant names an older build. The corrected connector needs the validated app below.</p><p><strong>Peyton Mail ${preview.build.version} · Build ${preview.build.build}</strong></p><ul><li>Use the newest already-read Inbox message starting with <strong>[Peyton test]</strong>.</li><li>Use the app’s Save As flow for one attachment, at most 25 MB, in this ticket’s project folder.</li><li>Preserve read flags, labels and stars. No sending, deletion, mailbox changes or unrelated message reads.</li></ul><p>${preview.checkOnly ? 'This runs one native app check only. The stopped AI mission remains stopped; no worker will start.' : 'Peyton continues automatically when sign-in and existing queue limits allow.'} This replaces the old build target, keeps the original approval in history, and does not reset an attempted operation.</p><details><summary>Exact target and limits</summary><p>${preview.build.path}</p><p>Previous: ${preview.sourcePermission.limits}</p><p>Updated: ${preview.permission.limits}</p></details><p class="hint">No new AI spending allowance or final acceptance is granted.</p><div class="actions"><button class="button" type="button" data-action="ticket" data-id="${key}" autofocus>Go back</button><button class="button primary" type="submit">Use corrected app</button></div></form>`
          )
        );
        return true;
      }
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
      await api(`/api/tickets/${dialog.key}/app-connector`, {
        approve: true,
        signature: values.signature,
        ...(values.mode === 'save-as'
          ? {
              mode: 'save-as',
              selector: 'read-peyton-test',
              destination: 'ticket-root',
              checkOnly: values.checkOnly === 'yes'
            }
          : {})
      });
      await refresh();
      ticketDialog(dialog.key);
      notify('Scope saved. Peyton will connect the app and continue automatically.');
      return true;
    }
  };
}

// A technical evidence gap is not an implicit request for a live connector.
export function localEvidenceBlock(ticket) {
  const b = ticket.executionBlocker;
  return (
    b?.kind === 'capability_unavailable' &&
    /\bcross[ -]build|\bcredential audit|\bnegative control|\bsigned (?:native|build)|\b(?:recording|recordings)\b/i.test(
      [b.reason, b.nextAction].join(' ')
    )
  );
}
