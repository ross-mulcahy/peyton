import { html, raw } from './html.js';
import { nextStep, todoList } from './next-step.js';
import { ownerFileMarkup } from './owner-file.js';
import { autopilotBanner } from './autonomy.js';

export const pageHeading = (title, description = '', buttons = '') =>
  html`<div class="page-heading"><div><h1 id="page-title" tabindex="-1">${title}</h1>${description && html`<p>${description}</p>`}</div><div class="actions">${raw(buttons)}</div></div>`;

export function createWorkspaceViews({
  state,
  ticketsHere,
  projectsHere,
  projectOf,
  code,
  label,
  projectOptions,
  projectPlanMarkup
}) {
  function card(ticket) {
    const step = nextStep(ticket, state.data);
    return html`<li><button class="ticket-card" data-action="ticket" data-id="${ticket.id}"><span class="ticket-code">${code(ticket)}${!state.projectId ? ` · ${projectOf(ticket)?.name ?? ''}` : ''}</span><h3>${ticket.title}</h3>${ticket.status !== 'done' && step.status !== 'Not started' && html`<span class="condition${step.needsYou ? ' needs-you' : ''}" title="${step.next}">${step.status}</span>`}<span class="card-meta">${ticket.phases.filter(p => p.status === 'completed').length}/${ticket.phases.length} phases${ticket.priority === 'high' ? html`<span class="priority high">High priority</span>` : ''}</span></button></li>`;
  }
  function boardView() {
    const tickets = ticketsHere(),
      projects = projectsHere();
    const project = projects.find(p => p.id === state.projectId);
    const filtered = tickets.filter(t =>
      `${t.title} ${t.requirements} ${projectOf(t)?.name}`.toLowerCase().includes(state.search.toLowerCase())
    );
    return html`${pageHeading(project?.name || `${state.workspace === 'work' ? 'Work' : 'Personal'} board`, '', html`<button class="button" data-action="scope">Scope with Peyton</button><button class="button primary" data-action="new-ticket">+ New ticket</button>`)}
      <div class="board-summary">${project && html`<button class="text-button" data-action="delivery" data-id="${project.id}">Delivery review</button>`}<span>${tickets.filter(t => t.status !== 'done').length} open</span><button class="text-button" data-action="view" data-id="attention">${tickets.filter(t => t.status !== 'done' && nextStep(t, state.data).needsYou).length} need you</button><span>${tickets.filter(t => t.status === 'done').length} completed</span></div>
      ${project && html`<details class="context-disclosure"><summary>Project context & plan</summary><p class="prewrap">${project.brief || 'No project brief recorded.'}</p><p class="hint prewrap">${project.path || 'No project folder · text work only'}</p><div class="actions"><button class="button" data-action="view" data-id="inbox">Project Inbox</button><button class="text-button" data-action="edit-project" data-id="${project.id}">Edit project & permissions</button></div>${state.data.runs.filter(run => run.projectId === project.id && run.type === 'scope').at(-1)?.imported === true && raw(projectPlanMarkup(project))}</details>${autopilotBanner(project, state.data)}`}
      ${project && state.data.runs.filter(run => run.projectId === project.id && run.type === 'scope').at(-1)?.imported !== true && raw(projectPlanMarkup(project))}
      <div class="toolbar"><div class="board-label"><strong>Tickets</strong><span class="muted">${filtered.length}</span></div><div class="toolbar-controls"><label class="visually-hidden" for="project-filter">Filter by project</label><select id="project-filter"><option value="">All projects</option>${raw(projectOptions(state.projectId))}</select><search class="search-box"><label class="visually-hidden" for="ticket-search">Search tickets</label><input id="ticket-search" type="search" value="${state.search}" placeholder="Search tickets…" autocomplete="off"></search></div></div>
      ${
        !projects.length
          ? html`<div class="empty-state"><h2>Create your first project</h2><p>Add a project, then capture a ticket or scope an idea with Peyton.</p><button class="button primary" data-action="new-project">New project</button></div>`
          : html`<div class="board">${['inbox', 'ready', 'in_progress', 'review', 'done'].map(status => {
              const items = filtered
                .filter(t => t.status === status)
                .sort(
                  (a, b) => ({ high: 0, medium: 1, low: 2 })[a.priority] - { high: 0, medium: 1, low: 2 }[b.priority]
                );
              const list = html`<ul class="ticket-list" role="list">${items.map(card)}</ul>`;
              return html`<section class="column" data-status="${status}"><div class="column-header"><span class="column-dot" aria-hidden="true"></span><h2>${label(status)}</h2><span class="column-count">${items.length}</span></div>${status === 'done' && items.length && !state.search ? html`<details class="completed-tickets"><summary>Show completed tickets</summary>${list}</details>` : list}${!items.length && html`<p class="empty-lane">${state.search ? 'No matches' : 'No tickets'}</p>`}${status === 'inbox' && html`<button class="column-add" data-action="new-ticket">+ Add ticket</button>`}</section>`;
            })}</div>`
      }`;
  }
  function attentionView() {
    const rows = todoList(state.data, { workspace: state.workspace, projectId: state.projectId || undefined });
    return html`${pageHeading('What you need to do', `${rows.length} ${rows.length === 1 ? 'step' : 'steps'} waiting on you, ordered by what they unblock.`)}${rows.length ? html`<ol class="row-list todo-list">${rows.map(({ ticket, step }, index) => html`<li class="list-row"><div><span class="badge neutral">${step.status}${step.unblocks.length ? ` · unblocks ${step.unblocks.length}` : ''}</span><h2>${ticket.title}</h2>${!step.ownerFile && html`<p>${step.next}</p>`}<p class="hint">${state.projectId ? '' : `${projectOf(ticket)?.name ?? ''} · `}${code(ticket)}</p></div>${step.ownerFile ? html`${raw(ownerFileMarkup(ticket, { primary: index === 0 }))}<button class="text-button" data-action="ticket" data-id="${ticket.id}">Open ticket</button>` : html`<button class="button${index === 0 ? ' primary' : ''}" data-action="${step.action.key === 'review' ? 'review' : 'ticket'}" data-id="${ticket.id}">${step.action.key === 'review' ? 'Review deliverables' : step.action.label}</button>`}</li>`)}</ol>` : html`<div class="empty-state"><h2>Nothing needs you right now.</h2><p>Answers, approvals and reviews appear here when needed.</p><button class="button" data-action="view" data-id="board">Back to board</button></div>`}`;
  }
  return { boardView, attentionView };
}
