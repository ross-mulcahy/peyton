import { html } from './html.js';

export function recoveryChoice(plan) {
  if (!plan) return '';
  return html`<section class="notice"><label><input type="checkbox" name="recoveryKey" value="${plan.key}"> Investigate the highest-impact blocker only</label>
 <h3>${plan.title}</h3><p>${plan.impact} downstream · ${plan.attempts} earlier verification attempts · ${plan.prior}${plan.priorBuild ? ' · Build ' + plan.priorBuild : ''}</p>
 <p>${plan.reason}</p><ol>${plan.checks.map(text => html`<li>${text}</li>`)}</ol>
 ${plan.requests.map(text => html`<p class="hint">${text}</p>`)}
 <p class="hint">Uses available local checks and any matching one-use grants. No model calls, ticket approval or automatic queue restart.</p></section>`;
}
export function recoveryResult(result) {
  if (!result?.attempts?.length) return '';
  return html`<details class="mission-replan"><summary>${result.title} · ${result.resolved ? 'Technical evidence verified' : 'Recovery held'}</summary>
 <p>${result.reason}</p>
 ${
   result.phaseCompleted
     ? html`<p class="prewrap">${result.summary}</p>`
     : html`<ul>${result.attempts.map(
         a => html`<li>${a.fact} · ${a.status}
 ${a.evidence?.builds?.map(b => html`<p>Build ${b.build} · <code>${b.cdhash}</code></p>`)}
 ${a.evidence?.probes?.map(p => html`<p>${p.id} · status ${p.code} · exit ${p.exit}</p>`)}
 ${a.evidence?.counts?.map(c => html`<p>${c.location} · ${c.files} files · ${c.candidates} flagged</p>`)}</li>`
       )}</ul>`
 }</details>`;
}
