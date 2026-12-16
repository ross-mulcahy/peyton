import { html } from './html.js';

export const questionLabel = question => question.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
const openTicket = target =>
  html`<button type="button" class="text-button" data-action="ticket" data-id="${target.ticketId}">${target.title}</button>`;

export function replanMarkup(plan) {
  if (!plan) return '';
  return html`<details class="mission-replan"><summary>${plan.reason === 'desktop' ? 'Evidence plan · held' : 'Replan'} · ${plan.steps.length} steps</summary>
 <p>${plan.detail}</p><ol>${plan.steps.map(s => html`<li><strong>${s.title}</strong><p>${s.detail}</p>${s.criteria.length > 0 && html`<details><summary>Acceptance criteria</summary><ul>${s.criteria.map(c => html`<li>${c}</li>`)}</ul></details>`}</li>`)}</ol>
 <p class="hint">The original scope, checks and owner approval still apply.</p></details>`;
}

export function advice(group) {
  return html`${group.conflict ? html`<p>Previous answers conflict. Choose an answer for this work.</p><ul>${group.sources.map(s => html`<li>${s.label} · ${s.answer}</li>`)}</ul>` : group.recommendation ? html`<p><strong>${group.reusable ? 'Saved preference' : 'Suggested answer'}</strong> · ${group.recommendation.answer}</p><p class="hint">From ${group.recommendation.label}</p>` : group.sensitive && html`<p class="hint">This needs your decision. Peyton won’t reuse an approval.</p>`}
 ${group.related.length > 0 && html`<details><summary>Related project decisions</summary>${group.related.map(d => html`<p>${d.text}</p>`)}</details>`}`;
}

export function groupDialog(g) {
  return html`<form data-home="group-answer"><h2>${questionLabel(g.question)}</h2>${advice(g)}
 <h3>Affected work</h3><ul>${g.targets.map(t => html`<li>${openTicket(t)} · ${questionLabel(t.question)}<p class="hint">Next · review the answer before continuing ${t.phase || 'the ticket'}.</p></li>`)}</ul>
 <input type="hidden" name="version" value="${g.version}"><label>Your answer<textarea name="answer" required maxlength="10000" rows="3">${g.recommendation?.answer || ''}</textarea></label>
 ${g.key && !g.conflict && html`<label><input type="checkbox" name="remember"> Remember this ${g.key} for future L4 questions in this project</label><p class="hint">Use a short display value. Manage saved answers in Project knowledge.</p>`}
 <p class="hint">Peyton reviews each affected ticket separately. Existing holds and permission requirements stay in place.</p>
 <div class="form-footer"><button class="button" type="button" data-action="close">Cancel</button><button type="submit" class="button primary">Answer ${g.targets.length === 1 ? 'this question' : g.targets.length + ' questions'} &amp; review</button></div></form>`;
}

export function preferenceList(data, project) {
  const values = (data.questionDefaults ?? []).filter(s => s.projectId === project.id);
  return values.length
    ? html`<h3>Saved answers for L4</h3>${values.map(s => html`<form data-home="forget-answer"><input type="hidden" name="key" value="${s.key}"><input type="hidden" name="sourceId" value="${s.sourceId}"><p>${s.key} · ${s.current ? s.answer : 'Source changed · reuse disabled'}</p><button class="text-button" type="submit">Stop reusing</button></form>`)}`
    : '';
}
export function homeDecisions(decisions, data, workspace) {
  const groups = (data.decisionGroups ?? []).filter(g =>
    data.projects.some(p => p.workspace === workspace && p.id === g.projectId)
  );
  const result = [],
    seen = new Set();
  for (const row of decisions) {
    const pending = (row.ticket.questions ?? []).filter(q => !q.answer);
    const related = groups.filter(g => g.targets.some(t => t.ticketId === row.ticket.id));
    if (!pending.length || !related.length) {
      result.push(row);
      continue;
    }
    for (const g of related) {
      if (seen.has(g.version)) continue;
      seen.add(g.version);
      result.push({ ...row, group: g });
    }
  }
  return result;
}
export function decisionCard(g, projectName, consequence) {
  const shared = g.targets.length > 1;
  return html`<article class="home-item"><p class="hint">${projectName} · ${shared ? g.targets.length + ' questions' : 'Decision'}</p>
 <h3>${shared ? 'One answer for ' + new Set(g.targets.map(t => t.ticketId)).size + ' tickets' : g.targets[0].title}</h3>
 <p>${questionLabel(g.question)}</p>${advice(g)}
 <p class="hint">${shared ? 'Peyton will review each ticket against your answer.' : consequence}</p>
 ${g.groupable && g.targets.length <= 100 ? html`<button class="button" type="button" data-action="group-answer" data-id="${g.version}">Review &amp; answer</button>` : g.targets.map(openTicket)}</article>`;
}
