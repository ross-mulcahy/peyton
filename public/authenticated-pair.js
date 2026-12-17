import { html } from './html.js';

const labels = {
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
 <p>Peyton will build two temporary copies, load and refresh your Gmail Inbox in each and check whether Keychain needs interaction. It cannot answer prompts or change your mail. Only check results and build details are saved.</p>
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
