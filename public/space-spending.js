import { html } from './html.js';
import { providerDisplay, providerName } from './provider-display.js';

export const reviewerFor = state =>
  state.data.reviewSettingsByWorkspace?.[state.workspace] ?? state.data.reviewSettings;
const spaceName = state => (state.workspace === 'work' ? 'Work' : 'Personal');
const permitted = state =>
  state.data.providerPolicies?.[state.workspace] ?? ['codex', 'anthropic', 'deepseek', 'openrouter'];

export function reviewerForm(state) {
  const review = reviewerFor(state) ?? { enabled: true, provider: 'auto', deepseekMaxUsdPerTicket: 0.25 };
  const providers = permitted(state);
  const title = spaceName(state);
  const selected = review.provider;
  const unavailable = selected !== 'auto' && !providers.includes(selected);
  return html`<form id="review-settings-form" action="/api/review/settings" method="post">
    <h2>Independent review · ${title}</h2>
    <p>A fresh reviewer checks changed files against the ticket. These choices apply only in ${title}.</p>
    <div class="checkbox"><input id="review-enabled" name="enabled" type="checkbox" ${review.enabled && 'checked'}><label for="review-enabled">Review changed work before it counts</label></div>
    <div class="field"><label for="review-provider">Reviewer, guidance and Ask Peyton</label>
      <select id="review-provider" name="provider" required>
        <option value="auto" ${selected === 'auto' && 'selected'}>${state.data.workProfile ? 'Automatic · no eligible default' : 'Automatic · permitted DeepSeek, then permitted Codex'}</option>
        ${unavailable && html`<option value="" selected disabled>Choose an allowed provider</option>`}
        ${providers.map(id => html`<option value="${id}" ${selected === id && 'selected'}>${providerName(id)}${id === 'anthropic' ? ' · Claude API' : ''}</option>`)}
      </select>
      <p class="hint">A named provider never falls back to another service. ${state.data.workProfile ? 'Choose Anthropic and confirm its prices before using review.' : ''}</p>
    </div>
    <div class="field"><label for="review-allowance">Automatic reviews and guidance per ticket · USD</label>
      <input id="review-allowance" name="deepseekMaxUsdPerTicket" type="number" min="0" max="5" step="0.01" value="${review.deepseekMaxUsdPerTicket}" required></div>
    <div class="checkbox"><input id="paid-decisions" name="allowPaidDecisions" type="checkbox" ${review.allowPaidDecisions && 'checked'}><label for="paid-decisions">Also use this allowance for automatic decision reviews with the selected direct API worker</label></div>
    <p class="hint">Select Anthropic or DeepSeek to enable paid decisions. These calls use the same per-ticket limit and need no further approval. Zero disables paid reviews and guidance.</p>
    <div class="field"><label for="chat-allowance">Ask Peyton per project in 24 hours · USD</label>
      <input id="chat-allowance" name="chatMaxUsdPerProjectDay" type="number" min="0" max="5" step="0.01" value="${review.chatMaxUsdPerProjectDay ?? 0.25}" required></div>
    <button class="button" type="submit" ${state.data.active && 'disabled'}>Save ${title} review settings</button>
  </form>`;
}

export function choice(state, id) {
  const info = providerDisplay(id),
    connection = state.data.connections?.[id];
  const rate = state.data.billingRates?.find(r => r.model === connection?.model);
  if (
    !info.metered ||
    (!info.toolLoop && !info.textOnly) ||
    !connection?.available ||
    !connection.lastCheck?.ok ||
    !rate ||
    rate.pendingIncrease ||
    !(Date.parse(rate.confirmedAt) + 30 * 86400000 > Date.now())
  )
    return null;
  return { provider: id, model: connection.model, checkedAt: connection.lastCheck.at, rateAt: rate.confirmedAt };
}

export function projectSpending(state) {
  const projects = (state.data.projects ?? []).filter(p => p.workspace === state.workspace);
  if (!projects.length) return '';
  const choices = permitted(state)
    .map(id => choice(state, id))
    .filter(Boolean);
  return html`<details class="context-disclosure"><summary>Automatic ticket execution · ${spaceName(state)}</summary>
  <p>Set a project limit once for newly queued phases. Only the matching provider and model can use it. It grants no file permissions. Explicit ticket limits still apply.</p>
  <p class="hint">The ceiling includes earlier project-funded execution, even after renewal. Unknown costs hold further automatic spending. By default this covers execution only. Chat, manually scoped plans and individually approved runs remain separate. Changing the key, check or prices requires a new allowance.</p>
  ${!choices.length && html`<p class="notice">Check an allowed direct API connection and confirm its prices first.</p>`}
  ${projects.map(project => {
    const grant = state.data.projectAllowances?.[project.id];
    const previous = grant?.active ? grant.grantId : '';
    return html`<details class="context-disclosure"><summary>${project.name} · ${grant?.active ? '$' + grant.spentUsd + ' of $' + grant.maxUsd : 'Approval per phase'}</summary>
     <p class="hint">${project.path || 'No folder'} · ${project.isolation === 'ticket' ? 'Ticket copies' : 'Shared folder'}</p>
     ${grant?.carriedReservations?.map(item => html`<p class="hint">Kept $${item.usd} reserved on ${new Date(item.at).toLocaleString()} for an unconfirmed charge. <button type="button" class="text-button" data-action="run" data-id="${item.runId}">View attempt</button></p>`)}
     ${
       grant?.active &&
       html`<form data-revoke-project="${project.id}"><input type="hidden" name="previous" value="${previous}">
      <p>${providerName(grant.provider)} · ${grant.model} · ${grant.includeGoals ? 'Execution and project goals' : 'Execution only'} · expires ${new Date(grant.expiresAt).toLocaleString()}</p>
      ${grant.uncertain && html`<p class="notice">An unresolved charge is holding automatic spending.</p>`}
      <button class="button" type="submit">Revoke future spending</button></form>`
     }
     ${
       choices.length > 0 &&
       html`<form data-fund-project="${project.id}">
      ${grant?.carry && html`<label class="checkbox"><input type="checkbox" name="carry" value="${grant.carry.digest}" required>Keep the full $${grant.carry.usd} reserved for failed calls with unknown charges. This reduces the new allowance. Previous work will not restart.</label>`}
      <input type="hidden" name="previous" value="${previous}"><input type="hidden" name="path" value="${project.path}"><input type="hidden" name="isolation" value="${project.isolation ?? 'shared'}">
      <div class="field"><label for="fund-provider-${project.id}">Worker and model</label><select name="connection" id="fund-provider-${project.id}">${choices.map(c => html`<option value="${JSON.stringify(c)}">${providerName(c.provider)} · ${c.model}</option>`)}</select></div>
      <div class="form-grid">
       <div class="field"><label for="fund-limit-${project.id}">Total ceiling · USD</label><input id="fund-limit-${project.id}" name="maxUsd" type="number" step="0.01" min="0.01" max="10000" required></div>
       <div class="field"><label for="fund-days-${project.id}">Days · up to price expiry</label><input id="fund-days-${project.id}" name="days" type="number" min="1" max="30" value="7" required></div>
      </div>
      ${project.adoption && html`<div class="checkbox"><input type="checkbox" name="includeGoals" id="fund-goals-${project.id}"><label for="fund-goals-${project.id}">Include planning, execution and automatic reviews, guidance and decisions for goals I queue on this project board. Requires a direct coding API. Per-ticket review limits still apply.</label></div>`}
      <div class="checkbox"><input id="fund-ok-${project.id}" name="approve" type="checkbox" required><label for="fund-ok-${project.id}">Allow automatic spending for newly queued phases of ${project.name} within this estimate</label></div>
      <button class="button primary" type="submit">Save project allowance</button>
     </form>`
     }
   </details>`;
  })}
 </details>`;
}

export async function submitProjectSpending(form, values, state, api) {
  const projectId = form.dataset?.fundProject || form.dataset?.revokeProject;
  if (!projectId) return false;
  const update = form.dataset.revokeProject
    ? { revoke: true }
    : {
        ...JSON.parse(values.connection),
        includeGoals: values.includeGoals === 'on',
        approve: values.approve === 'on',
        ...(values.carry ? { carry: values.carry } : {}),
        days: Number(values.days),
        maxUsd: Number(values.maxUsd),
        path: values.path,
        isolation: values.isolation
      };
  await api('/api/projects/' + projectId + '/allowance', {
    ...update,
    workspace: state.workspace,
    previous: values.previous || null
  });
  return true;
}

export function automaticScope(state, project) {
  if (!project?.adoption) return '';
  const grant = state.data.projectAllowances?.[project.id];
  const reviewer = reviewerFor(state);
  if (
    !grant?.active ||
    !providerDisplay(grant.provider).toolLoop ||
    project.autonomy !== 'L3' ||
    !project.testProfile?.commands?.length ||
    project.folderAccess?.mode !== 'read-write' ||
    project.isolation !== 'ticket' ||
    !reviewer?.enabled ||
    reviewer.provider !== grant.provider ||
    !(reviewer.deepseekMaxUsdPerTicket > 0) ||
    state.data.tickets.some(t => t.projectId === project.id && t.status !== 'done')
  )
    return html`<p class="hint">For automatic delivery, finish open tickets and configure L3, ticket copies, write access, checks, a coding allowance and the same funded reviewer in Spending controls.</p>`;
  return html`<div class="checkbox"><input type="checkbox" name="startAfterScope" id="start-after-scope" value="${grant.grantId}"><label for="start-after-scope">Automatically create and build these tickets in order with ${providerName(grant.provider)} · ${grant.model}</label></div>
 <p class="hint">Peyton will edit and test private copies, sharing requested files and test results with this provider. The project limit is $${grant.maxUsd} for execution plus up to $${reviewer.deepseekMaxUsdPerTicket} per ticket for review and guidance. You review the result before changes reach the original folder.</p>`;
}
