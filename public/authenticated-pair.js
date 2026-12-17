import { html } from './html.js';

const labels = {
  unsupported: 'Mail runtime changed. Review the new runtime before signed-in testing.',
  preflight: 'The offline signed test did not pass.',
  interrupted: 'The signed-in test was interrupted.',
  rendered:
    'No Keychain prompt. Rendered two real HTML emails at 360 and 900 pixels, checked for overflow and missing labels, then reopened the first.',
  insufficient: 'Fewer than two HTML emails in the sample. Content verification is incomplete.',
  preview: 'A real message preview could not be fetched.',
  render: 'The Mail renderer could not display a message.',
  overflow: 'A real email was wider than the reading pane.',
  empty: 'A real email had no visible body after formatting.',
  accessibility: 'A heading or labeled element was missing accessible text.',
  navigation: 'Returning to the first message failed.',
  refreshed: 'Keychain opened without a prompt. Inbox loaded and refreshed.',
  'interaction-required': 'macOS required interaction. Peyton stopped before a prompt could appear.',
  'access-denied': 'macOS denied access. A prompt could not be confirmed.',
  'no-account': 'No saved account was found.',
  'keychain-error': 'The saved account could not be read.',
  unsafe: 'Peyton could not verify that prompts were disabled.',
  'no-session': 'No usable Gmail session was available.',
  'sign-in': 'Keychain opened without a prompt. Google requires sign-in.',
  oauth: 'Keychain opened without a prompt. Google token renewal failed.',
  rotation: 'Google returned a replacement token. The check cannot update the saved account.',
  connect: 'Keychain opened without a prompt. Read-only Inbox connection failed.',
  load: 'Keychain opened without a prompt. Inbox loading failed.',
  refresh: 'Inbox loaded. Refresh failed.',
  disconnect: 'Inbox refreshed. Disconnect was not verified.',
  'different-account': 'The two builds used different accounts.',
  skipped: 'Skipped after the first result.',
  pending: 'No result yet. Peyton will not repeat an interrupted check automatically.'
};
export function authenticatedMarkup(ticket) {
  const { last } = ticket.authenticatedPair;
  return html`<h2>Signed-in Gmail check</h2>
 ${
   last &&
   html`<p><strong>${last.passed ? 'Both builds passed' : 'Comparison incomplete'}</strong> · ${new Date(last.at).toLocaleString()}</p>
 ${last.builds.map(b => html`<p>Build ${b.build} · ${labels[b.state] ?? 'Peyton could not verify the result.'}</p>`)}`
 }
 <details><summary>${last ? 'Run another comparison' : 'Test two signed builds'}</summary>
 <p>Peyton will build two temporary copies, load and refresh your Gmail Inbox, preview up to six messages in each copy and check two HTML emails at two widths. It checks for Keychain interaction and reopens the first message. It cannot answer prompts or change your mail. Only check results and build details are saved.</p>
 <button class="button" type="button" data-action="authenticated-pair" data-id="${ticket.id}">Allow one pair and test Gmail</button></details>`;
}
export function testAuthenticatedPair(ticket, api) {
  return api('/api/tickets/' + ticket.id + '/comparison', {
    action: 'authenticated',
    expectedUpdatedAt: ticket.updatedAt,
    approve: true,
    approval: ticket.authenticatedPair.approval
  });
}

export function inboxControls(project, data, mission) {
  const policy = data.inboxPolicies?.find(p => p.projectId === project.id);
  if (!policy) return '';
  return html`<section class="notice"><strong>Read-only Gmail testing · ${policy.enabled ? 'Automatic in L4' : policy.stale ? 'Permission expired' : 'Off'}</strong>
 ${mission?.checkingInbox && html`<p role="status">Checking two signed builds against the saved Gmail account…</p>`}
 ${mission?.inboxChecks?.map(c => html`<p>${c.passed ? (c.status === 'reused' ? 'Reused verified result' : c.contentChecked ? 'Two real HTML emails per build · two widths · label and return checks passed' : 'Inbox loaded and refreshed without a prompt') : (labels[c.status] ?? 'Comparison incomplete')}${c.builds.length ? (c.perBuild ? ' · Build ' : ' · Builds ') + c.builds.join(' and ') : ''} ${c.ticketId && html`<button type="button" class="text-button" data-action="ticket" data-id="${c.ticketId}">View ticket</button>`}</p>`)}
 <p class="hint">Only registered signed Mail copies can preview up to six Inbox messages per build. They render two real HTML emails at two widths, check layout and text labels and return to the first message. No mail content is saved in results. Workers receive no account access from this setting. Registered runtimes test each fresh L4 build in a signed diagnostic copy. Ticket-only comparisons can reuse a pass for 24 hours.</p>
 ${
   policy.enabled || policy.stale
     ? html`<button type="button" class="button" data-action="disable-inbox" data-id="${project.id}">Turn off automatic checks</button>`
     : html`<button type="button" class="button" data-action="enable-inbox" data-id="${project.id}" ${mission?.status === 'running' ? 'disabled' : ''}>Allow automatic read-only checks in L4</button>`
 }</section>`;
}
