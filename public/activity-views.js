import { html, raw } from './html.js';
import { pageHeading } from './workspace-views.js';

const message = text =>
  String(text ?? '').length > 320
    ? html`<p class="prewrap">${String(text).slice(0, 240)}…</p><details><summary>Full message</summary><p class="prewrap">${text}</p></details>`
    : html`<p class="prewrap">${text}</p>`;

export function queueView({ jobs, paused, tickets, worker, space }) {
  const active = jobs.filter(job => !['completed', 'cancelled'].includes(job.status));
  const history = jobs.filter(job => ['completed', 'cancelled'].includes(job.status)).toReversed();
  const entry = job => {
    const ticket = tickets.find(t => t.id === job.ticketId);
    return html`<article class="queue-entry"><span class="badge neutral">${job.category || job.status.replaceAll('_', ' ')}</span><h2>${ticket?.title ?? 'Ticket in Trash'}</h2>${message(job.reason)}<div class="actions">${ticket && html`<button class="text-button" data-action="ticket" data-id="${ticket.id}">Open ticket & progress</button>`}${raw(job.actions)}</div><details><summary>Execution details · ${job.runIds.length} attempts</summary><p>${job.mode === 'continue' ? 'Continue through assigned phases' : 'One phase only'}</p></details></article>`;
  };
  return html`${pageHeading('Queue', space + ' tickets · ' + (worker ? 'Worker active in ' + worker : 'One worker shared by both Spaces'), html`<button class="button" data-action="queue-toggle">${paused ? 'Resume both Spaces' : 'Pause both Spaces'}</button>`)}${paused && html`<p class="notice">Dispatch is paused across Work and Personal. A running phase may finish.</p>`}<h2 class="section-label">Current · ${active.length}</h2>${active.length ? html`<div class="row-list">${active.map(entry)}</div>` : html`<p class="notice">No current queue entries. Open a ticket to add work.</p>`}${history.length > 0 && html`<details class="context-disclosure"><summary>Completed & cancelled (${history.length})</summary><div class="row-list">${history.map(entry)}</div></details>`}`;
}

export function updatesView({ updates, supported, enabled, limit = 20, fileAllow = () => '' }) {
  const entry = update =>
    html`<article class="queue-entry"><span class="hint">${update.readAt ? 'Read' : 'Unread'} · ${new Date(update.createdAt).toLocaleString()}</span><h2>${update.title}</h2>${message(update.message)}${raw(fileAllow(update))}<div class="actions"><button class="button" data-action="open-update" data-id="${update.id}">Open update</button>${!update.readAt && html`<button class="text-button" data-action="update-read" data-id="${update.id}">Mark read</button>`}</div></article>`;
  const ordered = updates.toSorted(
    (a, b) => Number(Boolean(a.readAt)) - Number(Boolean(b.readAt)) || b.createdAt.localeCompare(a.createdAt)
  );
  const groups = Map.groupBy(ordered.slice(0, limit), u => u.ticketId || u.id);
  return html`${pageHeading('Updates', `${updates.filter(update => !update.readAt).length} unread`, html`<button class="button" data-action="updates-read">Mark all updates read</button>`)}<details class="context-disclosure"><summary>Desktop alerts · ${enabled ? 'on' : 'off'}</summary><p class="hint">${supported ? 'Keep Peyton open for desktop alerts. Notifications contain a generic workspace message; details stay in Peyton.' : 'Desktop alerts are unavailable in this browser or connection.'} Missed events stay in this inbox.</p>${supported && html`<button class="button" data-action="desktop-${enabled ? 'disable' : 'enable'}">${enabled ? 'Turn off desktop alerts' : 'Enable desktop alerts'}</button>`}</details>${updates.length ? html`<div class="row-list">${[...groups.values()].map(([first, ...rest]) => html`<div>${entry(first)}${rest.length > 0 && html`<details><summary>${rest.length} more for this ticket · ${rest.filter(u => !u.readAt).length} unread</summary>${rest.map(entry)}</details>`}</div>`)}</div>${updates.length > limit && html`<button class="button" data-action="more-updates">Show more updates · ${updates.length - limit} remaining</button>`}` : html`<div class="empty-state"><h2>No updates yet.</h2><p>Completed work and anything needing you will appear here.</p></div>`}`;
}
