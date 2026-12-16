import { html } from './html.js';
import { currentDecisions, needsReview } from './delivery.js';

export function knowledge(project, data, date) {
  const decisions = currentDecisions(project);
  const tickets = data.tickets.filter(t => t.projectId === project.id && t.workspace === project.workspace);
  const answers = tickets.flatMap(t => t.questions.filter(q => q.answer).map(q => ({ t, q })));
  const patterns = new Map();
  for (const t of tickets)
    for (const review of t.reviews ?? []) {
      if (review.decision !== 'request_changes' || !review.feedback?.trim()) continue;
      const key = review.feedback.trim().toLowerCase();
      if (!patterns.has(key)) patterns.set(key, new Set());
      patterns.get(key).add(t.id);
    }
  const recurring = [...patterns].filter(
    ([text, ids]) => ids.size >= 2 && !decisions.some(d => d.text.toLowerCase() === text)
  );
  return html`<section><h2>Project context</h2><p class="prewrap">${project.brief || 'No brief saved.'}</p>
    ${['goals', 'constraints', 'references'].map(k => project.context?.[k] && html`<h3>${k}</h3><p class="prewrap">${project.context[k]}</p>`)}
    <h2>Current decisions</h2>
    ${decisions.map(d => html`<article class="home-item"><p class="hint">${date(d.createdAt)} · Owner decision ${needsReview(d) ? '· Review suggested after 90 days' : ''}</p><p class="prewrap">${d.text}</p><p>${d.rationale}</p></article>`)}
    ${recurring.map(([text, ids]) => html`<article class="notice">Repeated feedback on ${ids.size} tickets · ${text}${[...ids].map(id => html`<button type="button" class="text-button" data-action="ticket" data-id="${id}">${tickets.find(t => t.id === id).title}</button>`)}</article>`)}
    <form data-home="remember" method="post" action="/api/projects/${project.id}/decisions">
      <label>New project decision<textarea name="text" required maxlength="4000"></textarea></label>
      <label>Source or rationale<input name="rationale" required maxlength="4000"></label>
      <label>Replaces<select name="supersedes"><option value="">Add as new</option>${decisions.map(d => html`<option value="${d.id}">${d.text.slice(0, 85)}</option>`)}</select></label>
      <p class="hint">Saving guides future work and may pause queued plans for review. Permissions stay unchanged.</p>
      <button class="button primary">Record decision</button></form>
    <details><summary>Ticket answers and sources (${answers.length})</summary>${answers.map(({ t, q }) => html`<article class="home-item"><button class="text-button" data-action="ticket" data-id="${t.id}">${t.title}</button><h3>${q.question}</h3><p>${q.answer}</p></article>`)}</details>
    <details><summary>Previous decisions</summary>${(project.decisions ?? []).filter(d => !decisions.includes(d)).map(d => html`<p>${date(d.createdAt)} · ${d.text}</p>`)}</details></section>`;
}
export function routines(project, data, date) {
  return html`<p>Local time on this Mac while Peyton is open. Missed runs produce one catch-up report. These reports go to Updates without using a model, spending money or changing tickets.</p>
    ${[
      ['brief', 'Delivery briefing'],
      ['blockers', 'Check for blockers'],
      ['knowledge', 'Review ageing decisions']
    ].map(([kind, title]) => {
      const r = data.routines?.find(r => r.kind === kind && r.projectId === project.id);
      return html`<form class="panel" data-home="routine" method="post" action="/api/projects/${project.id}/routines"><h2>${title}</h2><input type="hidden" name="kind" value="${kind}">
        <label class="checkbox"><input type="checkbox" name="enabled" ${r?.enabled && 'checked'}> Enable ${title}</label>
        <div class="actions"><label>Frequency<select name="cadence"><option value="daily">Daily</option><option value="weekly" ${r?.cadence === 'weekly' && 'selected'}>Every Monday</option></select></label>
        <label>Hour<select name="hour">${Array.from({ length: 24 }, (_, i) => html`<option value="${i}" ${(r?.hour ?? 8) === i && 'selected'}>${String(i).padStart(2, '0')}:00</option>`)}</select></label>
        <button class="button">Save routine</button></div><p class="hint">${r?.enabled ? 'Next run · ' + date(r.nextAt) : 'Off'}</p>
        ${r?.history.length > 0 && html`<details><summary>Recent reports</summary>${r.history.map(h => html`<p>${date(h.at)} · ${h.message}</p>`)}</details>`}</form>`;
    })}`;
}
