import { html } from './html.js';

export function saveWarning(site) {
  const health = site?.saveHealth;
  if (!health || !(health.rejected || health.nearLimit || health.conflicts)) return '';
  return html`<section class="notice" role="alert">
 <strong>${health.rejected ? 'Some changes did not save' : health.conflicts ? 'A save needs attention' : 'Storage is nearly full'}</strong>
 ${health.oversized > 0 && html`<p>A change was too large to save. Keep your draft open until it has been saved.</p>`}
 ${health.nearLimit && html`<p>The app has used at least 80% of the space for a single save.</p>`}
 ${health.conflicts > 0 && html`<p>Another edit arrived first. Check the latest version before saving your draft again.</p>`}
 <p>${health.succeeded} of ${health.attempts} saves succeeded. ${health.rejected} rejected. ${health.conflicts} unresolved conflicts.</p>
 </section>`;
}
