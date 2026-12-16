import { html } from './html.js';
import { checkScreenshotGroups } from './check-screenshots.js';

export function previewMarkup(ticket, project, runs, freshness, date) {
  const groups = checkScreenshotGroups(ticket, runs).groups.filter(g => g.scope === 'ticket');
  const latest = groups[0];
  const browser =
    project.testProfile?.browser?.webRoot &&
    ticket.status === 'review' &&
    freshness?.status === 'current' &&
    runs.some(r => r.id === freshness.runId && r.report?.checks?.some(c => c.kind === 'browser-ui' && c.passed));
  if (!latest && !browser) return '';
  const src = (group, img) => '/api/runs/' + group.run.id + '/artifacts/' + img.artifact.id + '/image';
  return html`<section class="panel"><h2>Try the delivery</h2>
  ${browser && html`<p>Fresh Chrome window for 10 minutes. Only checked static files are included. No live backend or sign-in.</p><button class="button" type="button" data-action="try-site" data-id="${ticket.id}" data-run="${freshness.runId}" data-at="${ticket.updatedAt}">Open static preview</button>`}
  ${
    latest &&
    html`<p class="hint">Saved screens from this revision. Select a point to add its location to review feedback, or use the keyboard to mark the centre.</p>
  ${latest.images.map(img => {
    const prior = groups.slice(1).find(g => g.images.some(i => i.artifact.path === img.artifact.path));
    const previous = prior?.images.find(i => i.artifact.path === img.artifact.path);
    return html`<details><summary>${img.label} · ${prior ? 'Compare attempts' : 'Inspect screen'}</summary>
    <div class="compare-screens">${prior && html`<figure><figcaption>Earlier · ${date(prior.run.startedAt)} · ${prior.passed ? 'Passed' : 'Failed'}</figcaption><img loading="lazy" src="${src(prior, previous)}" alt="Earlier ${img.label}"></figure>`}
    <figure><figcaption>Latest saved screen · ${date(latest.run.startedAt)} · ${latest.passed ? 'Passed' : 'Failed'}</figcaption><button type="button" data-action="mark-screen" data-label="${img.label}" data-run="${latest.run.id}" aria-label="Mark a point on ${img.label}"><img loading="lazy" src="${src(latest, img)}" alt="${img.label}"><svg aria-hidden="true" viewBox="0 0 100 100" preserveAspectRatio="none"></svg></button></figure></div></details>`;
  })}`
  }</section>`;
}
export async function previewAction(button, event, api, notify) {
  if (button.dataset.action === 'try-site') {
    button.disabled = true;
    try {
      await api('/api/tickets/' + button.dataset.id + '/preview', {
        runId: button.dataset.run,
        expectedUpdatedAt: button.dataset.at
      });
      notify('Preview opened in Chrome.');
    } finally {
      button.disabled = false;
    }
    return true;
  }
  if (button.dataset.action !== 'mark-screen') return false;
  const box = button.getBoundingClientRect();
  const x = event.detail ? Math.round((100 * (event.clientX - box.left)) / box.width) : 50;
  const y = event.detail ? Math.round((100 * (event.clientY - box.top)) / box.height) : 50;
  const pin = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
  pin.setAttribute('cx', String(x));
  pin.setAttribute('cy', String(y));
  pin.setAttribute('r', '3');
  button.querySelector('svg').append(pin);
  const feedback = document.getElementById('review-feedback');
  feedback.value +=
    (feedback.value ? '\n' : '') +
    '[' +
    button.dataset.label +
    ' · run ' +
    button.dataset.run +
    ' · ' +
    x +
    '% across, ' +
    y +
    '% down] ';
  feedback.setCustomValidity('');
  feedback.focus();
  return true;
}
