import { html } from './html.js';
import { checkBuild } from './check-screenshots.js';

/** Present saved observations separately from a worker's acceptance claims. */
export function evidenceMarkup(run) {
  if (run.type === 'verification' && run.report) {
    const report = run.report,
      scope = run.context?.project?.testProfile?.ticketIds;
    const scoped =
      scope?.length === 1 &&
      scope[0] === run.ticketId &&
      run.context?.ticket?.id === run.ticketId &&
      run.context?.ticket?.revision === run.revision;
    return html`<p class="hint"><strong>Saved automated checks</strong> · ${checkBuild(report) || 'Build identity not recorded'} · ${scoped ? 'Configured for this ticket' : 'General app checks'}</p><p class="hint">${{ 'native-smoke': 'App-owned native smoke test', 'browser-ui': 'Browser checks', 'command-tests': 'Command checks' }[report.coverage] || 'Automated checks'}. ${report.limitations?.join(' ') || 'These checks alone do not establish every acceptance criterion or live-account behavior.'}</p><details><summary>Check results & fingerprints</summary><ul>${(report.checks ?? []).map(check => html`<li>${check.name} · ${check.passed ? 'Passed' : 'Not passed'}</li>`)}</ul><p class="hint prewrap">Source: ${report.source?.sha256 || 'Not recorded'}
Build files: ${report.targets?.sha256 || 'Not recorded'}</p></details>`;
  }
  if (run.type === 'verification')
    return html`<p class="notice">No automated verification report is available. The response below does not establish passing checks.</p>`;
  const criteria = run.result?.evidence?.criteria ?? [];
  const gaps = criteria.filter(c => c.status !== 'met');
  return html`<p class="hint"><strong>Worker report</strong> · Statements below are reported by the worker. They are not independent observations.</p>${gaps.length > 0 && html`<p class="notice">The worker left ${gaps.length} reported ${gaps.length === 1 ? 'criterion' : 'criteria'} unmet or unchecked.</p>`}${criteria.length > 0 ? html`<details><summary>Worker-reported acceptance evidence (${criteria.length})</summary><ul>${criteria.map(c => html`<li><strong>${c.id} · ${{ met: 'Reported met', not_met: 'Reported not met', not_checked: 'Not checked' }[c.status] || 'Status not recorded'}</strong><p class="prewrap">${c.evidence}</p></li>`)}</ul></details>` : html`<p class="hint">No per-criterion evidence was reported.</p>`}`;
}

export const freshnessMarkup = evidence =>
  html`<p class="${evidence?.status === 'current' ? 'hint' : 'notice'}">${evidence?.message || 'A match between the saved checks and current build could not be established.'} Checked when this review opened.</p>`;
