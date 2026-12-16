import { html } from './html.js';
import { pageHeading } from './workspace-views.js';

export function historyRows(data, workspace, filters = {}) {
  const projects = new Map(data.projects.filter(p => p.workspace === workspace).map(p => [p.id, p.name]));
  const tickets = new Map(data.tickets.filter(t => projects.has(t.projectId)).map(t => [t.id, t]));
  const runs = data.runs.filter(r => projects.has(r.projectId));
  const match = r =>
    (!filters.project || filters.project === r.projectId) &&
    (!filters.ticket || filters.ticket === r.ticketId) &&
    (!filters.status || filters.status === r.status);
  return {
    projects,
    tickets,
    statuses: [...new Set(runs.map(r => r.status))],
    rows: runs
      .filter(match)
      .toReversed()
      .sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)))
  };
}

export function createHistory({ state, renderApp, providerName, date, providerIssue }) {
  let space,
    filters = {},
    limit = 40;
  function view() {
    if (space !== state.workspace) {
      filters = {};
      limit = 40;
      space = state.workspace;
    }
    const { projects, tickets, statuses, rows } = historyRows(state.data, space, filters);
    const filter = (key, title, options) =>
      html`<label>${title}<select data-history="${key}"><option value="">All</option>${options.map(([id, text]) => html`<option value="${id}" ${filters[key] === id && 'selected'}>${text}</option>`)}</select></label>`;
    const record = run =>
      html`<article class="list-row"><div><span class="badge ${run.status !== 'succeeded' && 'neutral'}">${run.status === 'running' && providerIssue(run) ? 'Waiting for provider' : run.status}</span><h2>${run.type === 'scope' ? 'Scope project work' : tickets.get(run.ticketId)?.title || 'Ticket run'}</h2><p>${projects.get(run.projectId)} · ${providerName(run.provider)} · ${run.phaseName} · ${date(run.startedAt)}${run.imported ? ' · Tickets imported' : ''}</p></div><button class="button" data-action="run" data-id="${run.id}">${run.type === 'scope' && run.status === 'succeeded' && !run.imported ? 'Review draft tickets' : 'View run'}</button></article>`;
    return html`${pageHeading('Run history', 'Recent attempts, results and evidence in this Space.')}<div class="history-filters">${filter('project', 'Project', [...projects])}${filter(
      'ticket',
      'Ticket',
      [...tickets.values()].filter(t => !filters.project || t.projectId === filters.project).map(t => [t.id, t.title])
    )}${filter(
      'status',
      'Status',
      statuses.map(s => [s, s])
    )}<button class="text-button" data-action="reset-history">Clear filters</button></div>
   <p role="status" class="hint">${Math.min(limit, rows.length)} of ${rows.length} runs</p>
   <div class="row-list">${rows.slice(0, limit).map(record)}</div>${!rows.length && html`<p class="notice">${Object.values(filters).some(Boolean) ? 'No matching runs.' : 'No runs yet.'}</p>`}
   ${rows.length > limit && html`<button class="button" data-action="more-runs">Show more runs</button>`}`;
  }
  function change(field) {
    const key = field.dataset.history;
    if (!key) return false;
    filters[key] = field.value;
    if (key === 'project') filters.ticket = '';
    limit = 40;
    renderApp();
    document.querySelector('[data-history="' + key + '"]').focus({ preventScroll: true });
    return true;
  }
  function handle(action) {
    if (action === 'reset-history') {
      filters = {};
      limit = 40;
      renderApp();
      document.querySelector('[data-history]').focus();
    } else if (action === 'more-runs') {
      const first = limit;
      limit += 40;
      renderApp();
      document.querySelectorAll('main [data-action=run]')[first]?.focus();
    } else return false;
    return true;
  }
  return { view, change, handle };
}
