import { createScreenshotUI } from './screenshots.js';
import { createBenchmarkUI } from './benchmarks.js';
import {
  recentProjects,
  rememberProject,
  recentIds,
  runOutcome,
  ticketQueueAttention,
  ticketNeedsAttention
} from '/ui-state.js';
import { createTicketControls, unresolved } from '/ticket-controls.js';
import { currentProject, pendingIdea, scopedCaptures } from '/capture-scope.js';
import { providerIssue, runProgress } from '/run-status.js';
import { progressPanel, progressContent } from '/progress.js';
import { createSettingsUI } from '/settings.js';
import { createWorkflowUI } from '/workflows.js';
import { createTrashUI } from '/trash.js';
import { createICloudUI } from '/icloud.js';
import { createAutomationUI } from '/automation.js';
import { createPlanningUI } from '/planning.js';
import { createDraftReviewUI } from '/draft-review.js';

const $ = selector => document.querySelector(selector);
const escape = value =>
  String(value ?? '').replace(
    /[&<>"']/g,
    char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]
  );
const label = value =>
  ({
    inbox: 'Inbox',
    ready: 'Ready',
    in_progress: 'In progress',
    review: 'Review',
    done: 'Done',
    needs_input: 'Needs your input',
    blocked: 'Blocked on Peyton',
    failed: 'Run failed',
    interrupted: 'Interrupted',
    cancelled: 'Cancelled',
    changes_requested: 'Changes requested'
  })[value] ?? value;
const providerName = value =>
  value === 'codex'
    ? 'Codex'
    : value === 'deepseek'
      ? 'DeepSeek'
      : value === 'local'
        ? 'Local tests · no AI'
        : 'Unassigned';
const permitted = (workspace = state.workspace) => state.data.providerPolicies?.[workspace] ?? ['codex', 'deepseek'];
const date = value =>
  new Date(value).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const code = ticket => `PT-${ticket.id.slice(0, 5).toUpperCase()}`;
const state = {
  data: null,
  workspace: localStorage.getItem('peyton-space') || 'work',
  view: 'board',
  projectId: localStorage.getItem(`peyton-project-${localStorage.getItem('peyton-space') || 'work'}`) || '',
  search: '',
  dialog: null,
  lastRunSignature: ''
};
const modal = $('#modal');
let toastTimer;
let rememberedProject = '';
const waitingFor = new Map();
let retryCatalog = [];
let progressDisconnected = false;
const trashUI = createTrashUI({ state, $, escape, api, openDialog, refresh, notify });
const icloudUI = createICloudUI({ state, $, escape, api, openDialog, refresh, notify });
const settingsUI = createSettingsUI({ state, $, escape, api, openDialog, refresh, notify });
const workflowUI = createWorkflowUI({
  state,
  $,
  escape,
  api,
  openDialog,
  refresh,
  notify,
  ticketDialog,
  providerName,
  workerFields,
  syncRunOptions,
  planProject,
  screenshots: (...args) => screenshotUI.markup(...args)
});
const screenshotUI = createScreenshotUI({
  state,
  $,
  escape,
  api,
  refresh,
  notify,
  ticketDialog,
  reviewDialog: workflowUI.reviewDialog
});
const draftReviewUI = createDraftReviewUI({ state, $, api, escape, providerName });
const planningUI = createPlanningUI({
  state,
  $,
  escape,
  api,
  openDialog,
  refresh,
  notify,
  ticketDialog,
  projectDialog,
  providerName,
  code
});
const automationUI = createAutomationUI({
  state,
  $,
  escape,
  api,
  openDialog,
  refresh,
  notify,
  ticketDialog,
  runDialog,
  renderApp,
  modal,
  fileAccessFields
});
const benchmarkUI = createBenchmarkUI({ state, api, openDialog, escape, refresh, notify, modal });
const ticketControls = createTicketControls({
  state,
  $,
  escape,
  api,
  openDialog,
  refresh,
  notify,
  ticketDialog,
  runDialog,
  automationUI
});
const projectOf = ticket => state.data.projects.find(project => project.id === ticket.projectId);
const projectsHere = () => state.data.projects.filter(project => project.workspace === state.workspace);
const ticketsHere = () =>
  state.data.tickets.filter(
    ticket => ticket.workspace === state.workspace && (!state.projectId || ticket.projectId === state.projectId)
  );
const runName = run =>
  run.type === 'scope'
    ? 'Scope project work'
    : state.data.tickets.find(t => t.id === run.ticketId)?.title || 'Ticket run';
const queuedAttention = ticket => ticketQueueAttention(ticket, state.data);
const needsAttention = ticket => ticketNeedsAttention(ticket, state.data, planningUI.blocked(ticket).length > 0);
const activeTicket = ticket => state.data.runs.some(run => run.ticketId === ticket.id && run.status === 'running');
const options = (values, selected, names = label) =>
  values
    .map(
      value =>
        `<option value="${escape(value)}" ${value === selected ? 'selected' : ''}>${escape(names(value))}</option>`
    )
    .join('');
const projectOptions = selected =>
  projectsHere()
    .map(
      project =>
        `<option value="${escape(project.id)}" ${project.id === selected ? 'selected' : ''}>${escape(project.name)}</option>`
    )
    .join('');

async function api(path, body, method = 'POST') {
  const response = await fetch(path, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json', 'X-Peyton-Token': state.data.csrf },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Request failed.');
  return data;
}
function notify(message) {
  const toast = $('#toast');
  toast.textContent = message;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.hidden = true;
  }, 5000);
}
function showError(error) {
  if (state.dialog?.kind === 'model-retry') {
    const loading = $('#retry-loading');
    if (loading) loading.hidden = true;
    if (!$('#model-retry-form') && !$('#retry-load-again')) {
      const retry = document.createElement('button');
      retry.id = 'retry-load-again';
      retry.type = 'button';
      retry.className = 'button';
      retry.dataset.action = 'change-model';
      retry.dataset.id = state.dialog.key;
      retry.textContent = 'Load models again';
      $('.dialog-body').append(retry);
    }
  }
  const target = modal.open ? $('#dialog-error') : null;
  if (target) {
    target.textContent = error.message;
    target.hidden = false;
    target.scrollIntoView({ block: 'nearest' });
  } else notify(error.message);
}
async function refresh(render = true) {
  state.data = await api('/api/state', undefined, 'GET');
  if (state.projectId && !projectsHere().some(p => p.id === state.projectId)) state.projectId = '';
  automationUI.onPoll();
  if (render) renderApp();
}
function openDialog(kind, key, title, body, eyebrow = '') {
  if (modal.open) modal.close();
  state.dialog = { kind, key };
  modal.classList.toggle('ticket-dialog', kind === 'ticket' && Boolean(key));
  modal.innerHTML = `<header class="dialog-header"><div>${eyebrow ? `<p class="eyebrow">${escape(eyebrow)}</p>` : ''}<h1 id="dialog-title">${escape(title)}</h1></div><button type="button" class="close-button" data-action="close" aria-label="Close dialog">×</button></header><div class="dialog-body"><div id="dialog-error" class="error" role="alert" hidden></div><p id="dialog-announcement" class="visually-hidden" role="status" aria-live="polite"></p>${body}</div>`;
  modal.showModal();
}
modal.addEventListener('close', () => {
  if (!modal.open) state.dialog = null;
});

function renderApp() {
  const data = state.data;
  localStorage.setItem(`peyton-project-${state.workspace}`, state.projectId);
  const selectedProject = currentProject(state);
  const selectedKey = `${state.workspace}/${state.projectId}`;
  if (selectedProject && selectedKey !== rememberedProject) rememberProject(localStorage, selectedProject);
  rememberedProject = selectedKey;
  $('#spaces').innerHTML =
    `<label for="space-select">Space</label><select id="space-select" name="space">${['work', 'personal'].map(space => `<option value="${space}" ${state.workspace === space ? 'selected' : ''}>${space === 'work' ? 'Work' : 'Personal'}</option>`).join('')}</select>`;
  const inboxCount = (data.captures ?? []).filter(c => c.workspace === state.workspace && pendingIdea(c)).length;
  const needs = data.tickets.filter(t => t.workspace === state.workspace && needsAttention(t)).length;
  const nav = ([value, symbol, title], shared = false) =>
    `<button class="nav-button" data-action="view" data-id="${value}" data-scope="${shared ? 'shared' : 'space'}" ${state.view === value && (shared || !state.projectId) ? 'aria-current="page"' : ''}><span class="nav-symbol" aria-hidden="true">${symbol}</span>${title}${value === 'updates' && data.notifications.some(u => u.workspace === state.workspace && !u.readAt) ? `<span class="nav-count">${data.notifications.filter(u => u.workspace === state.workspace && !u.readAt).length}</span>` : ''}${value === 'inbox' && inboxCount ? `<span class="nav-count">${inboxCount}</span>` : ''}${value === 'attention' && needs ? `<span class="nav-count">${needs}</span>` : ''}</button>`;
  $('#workspace-heading').textContent = `${state.workspace === 'work' ? 'Work' : 'Personal'} workspace`;
  $('#views').innerHTML = [
    ['inbox', '▱', 'Inbox'],
    ['board', '▦', 'Board'],
    ['attention', '◉', 'Needs me'],
    ['queue', '⇢', 'Queue'],
    ['updates', '◉', 'Updates']
  ]
    .map(item => nav(item))
    .join('');
  $('#tools').innerHTML =
    [
      ['runs', '↻', 'Run history'],
      ['spending', '$', 'Spending controls'],
      ['trash', '⌫', 'Trash'],
      ['connections', '⚙', 'Connections']
    ]
      .map(item => nav(item))
      .join('') +
    [
      ['icloud', '☁', 'iCloud · shared'],
      ['backups', '⇩', 'Backups · shared']
    ]
      .map(item => nav(item, true))
      .join('');
  const recent = recentProjects(data.projects, state.workspace, recentIds(localStorage, state.workspace));
  $('#projects').innerHTML =
    recent
      .map(
        project =>
          `<button class="nav-button project-link" data-action="project" data-id="${escape(project.id)}" ${state.projectId === project.id ? 'aria-current="page"' : ''}><span class="project-square" aria-hidden="true"></span><span>${escape(project.name)}</span></button>`
      )
      .join('') +
    (recent.length ? '' : '<p class="hint sidebar-caption">No projects yet</p>') +
    `<button class="nav-button all-projects-link" data-action="all-projects" ${state.view === 'projects' ? 'aria-current="page"' : ''}>All projects <span class="nav-count">${projectsHere().length}</span></button>`;
  if (data.buildInfo) {
    $('#build-version').textContent = `v${data.buildInfo.version} · Build ${data.buildInfo.build}`;
    $('#build-version').title =
      `Built ${data.buildInfo.builtAt || 'development'} · ${data.buildInfo.sourceSha256?.slice(0, 12) || 'unversioned'}`;
  }
  $('#breadcrumb').textContent =
    `Workspace / ${state.workspace === 'work' ? 'Work' : 'Personal'}${state.projectId ? ` / ${data.projects.find(p => p.id === state.projectId)?.name}` : ''}`;
  $('#connection-count').textContent = Object.values(data.connections).filter(c => c.available).length;
  $('#main').innerHTML =
    state.view === 'projects'
      ? projectsView()
      : state.view === 'queue'
        ? automationUI.queueView()
        : state.view === 'updates'
          ? automationUI.updatesView()
          : state.view === 'spending'
            ? automationUI.spendingView()
            : state.view === 'trash'
              ? trashUI.view()
              : state.view === 'icloud'
                ? icloudUI.view()
                : state.view === 'inbox'
                  ? workflowUI.inboxView()
                  : state.view === 'board'
                    ? boardView()
                    : state.view === 'attention'
                      ? attentionView()
                      : state.view === 'runs'
                        ? runsView()
                        : state.view === 'backups'
                          ? icloudUI.summary() + settingsUI.backupsView()
                          : connectionsView();
  document.title = `${state.view === 'projects' ? 'Projects' : state.view === 'queue' ? 'Queue' : state.view === 'updates' ? 'Updates' : state.view === 'spending' ? 'Spending controls' : state.view === 'trash' ? 'Trash' : state.view === 'icloud' ? 'iCloud' : state.view === 'inbox' ? 'Inbox' : state.view === 'board' ? 'Board' : state.view === 'attention' ? 'Needs me' : state.view === 'runs' ? 'Run history' : state.view === 'backups' ? 'Backups' : 'Connections'} · Peyton`;
}
function heading(title, description, buttons = '', eyebrow = 'YOUR WORK, IN MOTION') {
  return `<div class="page-heading"><div><p class="eyebrow">${escape(eyebrow)}</p><h1 id="page-title" tabindex="-1">${escape(title)}</h1><p>${escape(description)}</p></div><div class="actions">${buttons}</div></div>`;
}
function projectsView() {
  return (
    heading(
      `${state.workspace === 'work' ? 'Work' : 'Personal'} projects`,
      'Choose a project to see its tickets, ideas and decisions.',
      '<button class="button primary" data-action="new-project">New project</button>',
      'ALL PROJECTS'
    ) +
    `<div class="project-directory">${
      projectsHere()
        .map(
          project =>
            `<article class="connection-card"><h2>${escape(project.name)}</h2><p>${escape(project.brief.slice(0, 180) || 'Add context to guide the work.')}</p><p class="hint">${state.data.tickets.filter(t => t.projectId === project.id && t.status !== 'done').length} open tickets</p><button class="button" data-action="project" data-id="${project.id}">Open project</button></article>`
        )
        .join('') || '<p class="notice">No projects in this Space yet.</p>'
    }</div>`
  );
}
function changeSpace(workspace) {
  if (!['work', 'personal'].includes(workspace)) return;
  state.workspace = workspace;
  localStorage.setItem('peyton-space', workspace);
  state.projectId = '';
  state.search = '';
  state.view = 'board';
  renderApp();
}
function boardView() {
  const tickets = ticketsHere();
  const filtered = tickets.filter(t =>
    `${t.title} ${t.requirements} ${projectOf(t)?.name}`.toLowerCase().includes(state.search.toLowerCase())
  );
  const projects = projectsHere();
  const selectedProject = projects.find(p => p.id === state.projectId);
  const title = selectedProject?.name || `${state.workspace === 'work' ? 'Work' : 'Personal'} board`;
  return (
    heading(
      title,
      'A little structure. A clear next step. Everything in one place.',
      `<button class="button" data-action="new-project">New project</button><button class="button primary" data-action="new-ticket">+ New ticket</button>`
    ) +
    `<div class="stats">${[
      ['Open tickets', tickets.filter(t => t.status !== 'done').length],
      ['In progress', tickets.filter(t => t.status === 'in_progress').length],
      ['Needs your input', tickets.filter(needsAttention).length],
      ['Completed', tickets.filter(t => t.status === 'done').length]
    ]
      .map(
        ([name, count]) =>
          `<div class="stat"><span class="stat-label">${name}</span><span class="stat-value">${count.toString().padStart(2, '0')}</span></div>`
      )
      .join('')}</div>` +
    `<div class="brief-panel"><span class="brief-icon" aria-hidden="true">p</span><div class="brief-copy"><h2>Start with the outcome. Peyton can help with the steps.</h2><p>Turn an idea into focused draft tickets, with requirements and a plan you can review.</p></div><button class="button primary" data-action="scope">Scope with Peyton</button></div>` +
    (selectedProject
      ? `<div class="project-banner"><div><h2>Project context</h2><p class="prewrap">${escape(selectedProject.brief || 'Add the goals and conventions Peyton should use when scoping work.')}</p><p>${escape(selectedProject.path || 'No project folder · text work only')}</p><p class="hint">${(selectedProject.decisions ?? []).filter(d => !(selectedProject.decisions ?? []).some(other => other.supersedes === d.id)).length} current project decisions · included in every run</p></div><button class="button" data-action="view" data-id="inbox">Project Inbox (${scopedCaptures(state).filter(pendingIdea).length})</button><button class="text-button" data-action="edit-project" data-id="${escape(selectedProject.id)}">Edit project</button></div>`
      : '') +
    projectPlanMarkup(selectedProject) +
    `<div class="toolbar"><div class="board-label"><strong>All tickets</strong><span class="muted">${filtered.length}</span></div><div class="toolbar-controls"><label class="visually-hidden" for="project-filter">Filter by project</label><select id="project-filter"><option value="">All projects</option>${projectOptions(state.projectId)}</select><search class="search-box"><label class="visually-hidden" for="ticket-search">Search tickets</label><input id="ticket-search" type="search" value="${escape(state.search)}" placeholder="Search tickets…" autocomplete="off"></search></div></div>` +
    (!projects.length
      ? `<div class="empty-state"><p class="eyebrow">A FRESH START</p><h2>Your next project starts here.</h2><p>Create a project and give Peyton a little context. Then capture your first ticket or ask Peyton to scope an idea.</p><button class="button primary" data-action="new-project">Create your first project</button></div>`
      : `<div class="board">${['inbox', 'ready', 'in_progress', 'review', 'done']
          .map(status => {
            const items = filtered
              .filter(t => t.status === status)
              .sort(
                (a, b) => ({ high: 0, medium: 1, low: 2 })[a.priority] - { high: 0, medium: 1, low: 2 }[b.priority]
              );
            return `<section class="column" data-status="${status}"><div class="column-header"><span class="column-dot" aria-hidden="true"></span><h2>${label(status)}</h2><span class="column-count">${items.length}</span></div><ul class="ticket-list" role="list">${items.map(card).join('')}</ul>${items.length ? '' : `<div class="empty-lane">${state.search ? 'No matching tickets' : { inbox: 'Ideas land here', ready: 'Scoped and ready', in_progress: 'One focused run at a time', review: 'Ready for a human look', done: 'Good work, delivered' }[status]}</div>`}${status === 'inbox' ? '<button class="column-add" data-action="new-ticket">+ Add ticket</button>' : ''}</section>`;
          })
          .join('')}</div>`) +
    `<p class="hint">Open a ticket to change its status, answer questions, or run its next phase. Queued phases follow your approved plan and permissions.</p>`
  );
}
function card(ticket) {
  return `<li><button class="ticket-card" data-action="ticket" data-id="${escape(ticket.id)}"><span class="ticket-code">${code(ticket)} · ${escape(projectOf(ticket)?.name)}</span><h3>${escape(ticket.title)}</h3>${ticket.status !== 'done' && planningUI.blocked(ticket).length ? `<span class="condition">Waiting for ${planningUI.blocked(ticket).length} prerequisite(s)</span>` : ''}${queuedAttention(ticket) ? '<span class="condition">Queue needs attention</span>' : ''}${ticket.status !== 'done' && ticket.condition ? `<span class="condition">${escape(label(ticket.condition))}</span>` : ''}<span class="card-meta"><span class="provider-badge">${providerName(ticket.provider)}</span><span class="priority ${ticket.priority}">${ticket.priority}</span><span>${ticket.phases.filter(p => p.status === 'completed').length}/${ticket.phases.length}</span></span></button></li>`;
}
function attentionView() {
  const tickets = ticketsHere().filter(needsAttention);
  return (
    heading(
      'A moment of your attention',
      'Questions, interrupted work, and deliverables waiting for your review.',
      '',
      'NEEDS ME'
    ) +
    (tickets.length
      ? `<div class="row-list">${tickets.map(ticket => `<div class="list-row"><div><span class="badge neutral">${escape(planningUI.blocked(ticket).length ? 'Waiting for prerequisites' : queuedAttention(ticket) ? 'Queue needs attention' : label(ticket.condition || ticket.status))}</span><h2>${escape(ticket.title)}</h2><p>${escape(projectOf(ticket)?.name)} · ${code(ticket)}</p></div><button class="button" data-action="${ticket.status === 'review' ? 'review' : 'ticket'}" data-id="${escape(ticket.id)}">${ticket.status === 'review' ? 'Review deliverables' : 'Open ticket'}</button></div>`).join('')}</div>`
      : `<div class="empty-state"><h2>Nothing needs you right now.</h2><p>When a worker asks a question or finishes its phases, you’ll find it here.</p><button class="button" data-action="view" data-id="board">Back to board</button></div>`)
  );
}
function runsView() {
  const runs = state.data.runs
    .filter(
      run => projectsHere().some(p => p.id === run.projectId) && (!state.projectId || state.projectId === run.projectId)
    )
    .toReversed();
  return (
    heading(
      'Every run has a record',
      'A history of the attempts, outputs, and decisions behind your work.',
      '',
      'RUN HISTORY'
    ) +
    (runs.length
      ? `<div class="row-list">${runs.map(run => `<div class="list-row"><div><span class="badge ${run.status === 'succeeded' ? '' : 'neutral'}">${escape(run.status === 'running' && providerIssue(run) ? 'Waiting for provider' : run.status)}</span><h2>${escape(runName(run))}</h2><p>${providerName(run.provider)} · ${escape(run.phaseName)} · ${date(run.startedAt)}${run.imported ? ' · Tickets imported' : ''}</p></div><button class="button" data-action="run" data-id="${escape(run.id)}">${run.type === 'scope' && run.status === 'succeeded' && !run.imported ? 'Review draft tickets' : 'View run'}</button></div>`).join('')}</div>`
      : '<div class="empty-state"><h2>No runs yet.</h2><p>Scope a project idea or start a ticket phase. You’ll see its progress and output here.</p></div>')
  );
}
function connectionsView() {
  return settingsUI.connectionsView();
}

function projectDialog(projectId = '') {
  const project = state.data.projects.find(p => p.id === projectId);
  openDialog(
    'project',
    projectId,
    project ? 'Project context' : 'Give your project a home',
    `<form id="project-form" action="/api/projects" method="post"><div class="field"><label for="project-name">Project name *</label><input id="project-name" name="name" required maxlength="100" value="${escape(project?.name)}" autofocus></div><div class="field"><label for="project-brief">Project brief</label><p class="hint" id="brief-help">Goals, audience, constraints, and decisions every ticket should align with.</p><textarea id="project-brief" name="brief" rows="5" maxlength="20000" aria-describedby="brief-help" placeholder="What are we trying to achieve? What does good look like?">${escape(project?.brief)}</textarea></div>${planningUI.contextFields(project)}<div class="field"><label for="project-path">Local project folder</label><p class="hint" id="path-help">Optional absolute path. Codex will work in this folder. Leave blank for text-only work.</p><input id="project-path" name="path" value="${escape(project?.path)}" placeholder="/Users/you/Projects/example" spellcheck="false" autocapitalize="none" aria-describedby="path-help"></div><div class="field"><label for="project-folder-access">Default folder access for Codex execution</label><select id="project-folder-access" name="folderAccess"><option value="read-only" ${project && project.folderAccess?.mode !== 'read-write' ? 'selected' : ''}>Read-only</option><option value="read-write" ${!project || project.folderAccess?.mode === 'read-write' ? 'selected' : ''}>Read and write · persist for this folder</option></select><p class="hint">Saving authorizes this exact folder for future execution phases. Applies only when a folder is configured. Scoping and decision reviews stay read-only; provider permissions and spending approvals still apply.</p></div><div class="form-footer"><span class="hint">${state.workspace === 'work' ? 'Work' : 'Personal'} workspace</span><button class="button primary" type="submit">${project ? 'Save context' : 'Create project'}</button></div></form>${project ? planningUI.permissionsMarkup(project) + planningUI.decisionsMarkup(project) + `<div class="form-footer"><button class="button danger" type="button" data-action="delete-item" data-kind="projects" data-id="${project.id}" ${state.data.active ? 'disabled' : ''}>Delete project</button></div>` : ''}`,
    'PROJECTS'
  );
  state.dialog.expectedUpdatedAt = project?.updatedAt ?? project?.createdAt;
}
function ticketDialog(ticketId = '') {
  if (!projectsHere().length) return projectDialog();
  const ticket = state.data.tickets.find(t => t.id === ticketId);
  const running = ticket && activeTicket(ticket);
  const project = ticket ? projectOf(ticket) : null;
  if (project) rememberProject(localStorage, project);
  const selectedProject = ticket?.projectId || state.projectId;
  const fixedProject = !ticket && currentProject(state);
  const runs = ticket ? state.data.runs.filter(run => run.ticketId === ticket.id).toReversed() : [];
  const next = ticket?.phases.find(p => p.status !== 'completed');
  openDialog(
    'ticket',
    ticketId,
    ticket ? ticket.title : 'Capture the next piece of work',
    `<div id="ticket-progress">${ticket ? progressPanel(runs[0], ticket) : ''}</div>${ticket ? `<div id="ticket-automation">${automationUI.ticketSummary(ticket)}</div>` : ''}<section><form id="ticket-form" action="/api/tickets" method="post"><div class="form-grid">${fixedProject ? `<div class="field"><p>Project: <strong>${escape(fixedProject.name)}</strong></p><input type="hidden" id="ticket-project" name="projectId" value="${fixedProject.id}"></div>` : `<div class="field"><label for="ticket-project">Project *</label><select id="ticket-project" name="projectId" ${ticket ? 'disabled' : ''}>${projectOptions(selectedProject)}</select></div>`}<div class="field"><label for="ticket-priority">Priority</label><select id="ticket-priority" name="priority">${options(['low', 'medium', 'high'], ticket?.priority || 'medium', v => v[0].toUpperCase() + v.slice(1))}</select></div></div><div class="field"><label for="ticket-title">Title *</label><input id="ticket-title" name="title" required maxlength="200" value="${escape(ticket?.title)}" autofocus ${running ? 'disabled' : ''}></div><div class="field"><label for="ticket-requirements">Requirements</label><textarea id="ticket-requirements" name="requirements" rows="4" maxlength="20000" ${running ? 'disabled' : ''} placeholder="Describe the outcome, boundaries, and necessary context.">${escape(ticket?.requirements)}</textarea></div><div class="field"><label for="ticket-acceptance">Acceptance criteria</label><textarea id="ticket-acceptance" name="acceptance" rows="3" maxlength="20000" ${running ? 'disabled' : ''} placeholder="What observable evidence will show this is finished?">${escape(ticket?.acceptance)}</textarea></div><div class="form-grid"><div class="field"><label for="ticket-phases">Phases · one per line</label><textarea id="ticket-phases" name="phases" maxlength="800" ${running ? 'disabled' : ''}>${escape(ticket?.phases.map(p => p.name).join('\n') || 'Execute\nVerify')}</textarea></div><div><div class="field"><label for="ticket-provider">Default worker</label><select id="ticket-provider" name="provider">${workerOptions(ticket ? ticket.provider : (permitted()[0] ?? null), state.workspace, true)}</select></div>${ticket ? `<div class="field"><label for="ticket-status">Board status</label><select id="ticket-status" name="status" ${running ? 'disabled' : ''}>${options(['inbox', 'ready', ...(running ? ['in_progress'] : []), 'review', 'done'], ticket.status)}</select></div>` : ''}</div></div><div class="form-footer"><span class="hint">${ticket ? `Revision ${ticket.revision}. ${ticket.baseline ? 'Scope is locked. Use Questions & Decisions to propose updates.' : 'Changing requirements or phases resets phase progress. Changing phase names clears phase assignments.'}` : 'Start small. You can refine this before running it.'}</span>${ticket ? `<button class="button danger" type="button" data-action="delete-item" data-kind="tickets" data-id="${ticket.id}" ${state.data.active ? 'disabled' : ''}>Delete ticket</button>` : ''}<button class="button primary" type="submit" ${running ? 'disabled' : ''}>${ticket ? 'Save ticket' : 'Create ticket'}</button></div></form></section>` +
      (ticket
        ? `${planningUI.ticketSummary(ticket)}<section><div class="toolbar"><h2>Phases</h2><button type="button" class="button" data-action="phase-recommendations" data-id="${ticket.id}" data-target="run">Review model recommendations</button><button class="button" data-action="review" data-id="${ticket.id}">Review deliverables</button></div><div id="phase-recommendations" role="region" aria-label="Phase recommendations"></div><ol class="phase-list" role="list">${ticket.phases.map((phase, index) => `<li class="phase-item"><span class="phase-number ${phase.status}">${phase.status === 'completed' ? '✓' : index + 1}</span><div class="phase-description"><strong>${escape(phase.name)}</strong><p class="hint">${escape(planningUI.assignmentLabel(ticket, phase))}</p><p>${phase.status === 'completed' ? escape(phase.evidence) : next?.id === phase.id ? 'Next phase' : 'Waiting for an earlier phase'}</p></div>${next?.id === phase.id && !running ? `<button class="text-button" data-action="manual-phase" data-id="${escape(ticket.id)}" ${planningUI.blocked(ticket).length ? 'disabled' : ''}>Complete manually</button>` : ''}</li>`).join('')}</ol>${next?.assignment?.provider === 'manual' ? '<p class="notice">This phase is assigned to you. Use Complete manually to record your evidence, or Edit plan to assign an AI worker.</p>' : next ? `<form id="execute-form" action="/api/queue" method="post"><div class="notice">${running ? 'A run is active. Live progress appears at the top of this ticket. You can close it and return later.' : `Next: ${escape(next.name)}. ${ticket.baseline ? 'Uses the approved ticket revision.' : 'Save ticket changes before starting.'} ${project.path ? `Project folder: ${escape(project.path)}` : 'No project folder set; Codex can produce text deliverables.'}`}</div>${workerFields(next.assignment?.provider === 'manual' ? null : (next.assignment?.provider ?? ticket.provider), ticket.workspace)}${fileAccessFields(project)}<div class="field"><label for="execution-mode">After this phase</label><select id="execution-mode" name="mode"><option value="continue" selected>Continue through assigned phases (recommended)</option><option value="one">Pause after the next phase only</option></select><p class="hint">Build hands off to Verify automatically. Questions, approvals, failures and manual work pause the ticket. Final acceptance remains yours.</p></div><button class="button primary" type="submit" ${state.data.active || ticket.questions.some(q => !q.answer) ? 'disabled' : ''}>Start ${escape(next.name)} &amp; follow plan</button></form>` : `<div class="notice">All phases are complete. Open Review deliverables to inspect the outputs, then accept or request changes.</div>`}</section><section><h2>Questions & decisions</h2>${ticket.questions.map(question => `<div class="question" data-question-id="${question.id}"><strong>${escape(question.question)}</strong>${question.answer ? `<p class="answer prewrap">${escape(question.answer)}</p>` : `<form data-form="answer" data-id="${escape(question.id)}" action="/api/tickets/${ticket.id}/questions/${question.id}" method="post"><label for="answer-${question.id}">Your answer</label><textarea id="answer-${question.id}" name="answer" required maxlength="10000"></textarea><button class="button" type="submit">Save answer</button></form>`}</div>`).join('')}${automationUI.questionHandoff(ticket)}${ticket.notes.map(note => `<div class="panel"><p class="prewrap">${escape(note.text)}</p><p class="hint">${ticket.notes.some(other => other.supersedes === note.id) ? 'Replaced decision' : 'Current decision'} · ${date(note.createdAt)}</p></div>`).join('')}<form id="note-form" action="/api/tickets/${ticket.id}/notes" method="post"><div class="field"><label for="ticket-note">Add a decision or context for the next run</label><textarea id="ticket-note" name="text" required maxlength="10000" ></textarea></div><button class="button" type="submit">Save decision & review</button></form></section>${screenshotUI.markup(ticket)}<section><h2>Run history & deliverables</h2><div id="ticket-runs">${runs.length ? runs.map(runMarkup).join('') : '<p class="hint">No runs yet. Start the next phase when the requirements are ready.</p>'}</div><div id="ticket-refresh" hidden class="notice">New updates are available. <button class="text-button" data-action="ticket-refresh-view" data-id="${escape(ticket.id)}">Show new updates</button></div></section>`
        : ''),
    ticket ? `${code(ticket)} · ${project.name}` : `${fixedProject?.name || state.workspace.toUpperCase()} / NEW TICKET`
  );
  if (ticket) {
    state.dialog.expectedUpdatedAt = ticket.updatedAt;
    if (next && $('#run-model')) {
      $('#run-model').value = next.assignment?.model ?? '';
      $('#run-effort').value = next.assignment?.effort ?? 'medium';
    }
    syncRunOptions();
    ticketControls.decorate(ticket);
  } else ticketControls.decorateDraft();
}
function workerOptions(selected, workspace, assignment = false) {
  const allowed = permitted(workspace);
  const valid = allowed.includes(selected);
  let html = assignment
    ? `<option value="" ${!selected ? 'selected' : ''}>Unassigned · manual work</option>`
    : `<option value="" disabled ${!valid ? 'selected' : ''}>${allowed.length ? 'Choose an allowed worker' : 'No providers allowed'}</option>`;
  if (assignment && selected && !valid)
    html += `<option value="${escape(selected)}" disabled selected>${providerName(selected)} · not allowed in ${workspace === 'work' ? 'Work' : 'Personal'}</option>`;
  return (
    html +
    allowed
      .map(
        provider =>
          `<option value="${provider}" ${selected === provider ? 'selected' : ''} ${!assignment && !state.data.connections[provider]?.available ? 'disabled' : ''}>${providerName(provider)}${!assignment && !state.data.connections[provider]?.available ? ' · setup needed' : ''}</option>`
      )
      .join('')
  );
}
function syncRunOptions() {
  const select = $('#run-provider');
  if (!select) return;
  const ticket = state.data.tickets.find(t => t.id === state.dialog?.key);
  const workspace =
    ticket?.workspace ??
    (state.dialog?.kind === 'create-project-from-idea'
      ? state.data.captures.find(c => c.id === state.dialog.key)?.workspace
      : null) ??
    state.workspace;
  const allowed = permitted(workspace);
  select.disabled = allowed.length === 0;
  $('#run-effort').disabled = select.value !== 'codex';
  const access = $('#run-access');
  if (access) access.disabled = select.value !== 'codex' || !projectOf(ticket)?.path || state.data.active;
  const form = $('#execute-form') || $('#scope-form') || $('#idea-project-form');
  const submit = form?.querySelector('button[type="submit"]');
  const activeRun = state.data.runs.find(run => run.status === 'running');
  const reason = form?.dataset.submitting
    ? 'Submitting your request…'
    : progressDisconnected
      ? 'Connection to Peyton lost. Your text is preserved; reconnecting automatically.'
      : state.data.maintenance
        ? 'A workspace backup or restore is in progress. Please wait.'
        : state.data.active
          ? `Peyton is running ${activeRun?.phaseName || 'another task'}. You can keep writing; this action becomes available when it finishes.`
          : !allowed.includes(select.value)
            ? 'Choose a worker allowed in this Space. Permissions are managed in Connections.'
            : !state.data.connections[select.value]?.available
              ? 'This worker is unavailable. Check Connections or choose another allowed worker.'
              : ticket?.questions.some(q => !q.answer)
                ? 'Answer the ticket’s outstanding questions before continuing.'
                : ticket && unresolved(ticket)
                  ? 'Review Peyton’s pending decision assessment before continuing.'
                  : ticket && planningUI.blocked(ticket).length
                    ? 'Waiting for prerequisite tickets to be accepted.'
                    : ticket?.phases.find(p => p.status !== 'completed')?.assignment?.provider === 'manual'
                      ? 'The next phase is manual. Record its completion before continuing.'
                      : '';
  if (submit) {
    submit.disabled = Boolean(reason);
    let status = form.querySelector('#run-availability');
    if (!status) {
      status = document.createElement('p');
      status.id = 'run-availability';
      status.className = 'hint';
      status.setAttribute('role', 'status');
      const footer = form.querySelector('.form-footer');
      if (footer) footer.before(status);
      else form.append(status);
      submit.setAttribute('aria-describedby', status.id);
    }
    const message = reason || (form.id === 'scope-form' ? 'Ready to generate draft tickets.' : 'Ready to start.');
    if (status.textContent !== message) status.textContent = message;
  }
  let hint = $('#provider-policy-hint');
  if (!hint) {
    hint = document.createElement('p');
    hint.id = 'provider-policy-hint';
    hint.className = 'hint';
    select.parentElement.append(hint);
  }
  hint.textContent = allowed.length
    ? `Allowed in ${workspace === 'work' ? 'Work' : 'Personal'}: ${allowed.map(providerName).join(', ')}. Permissions are managed in Connections.`
    : `AI providers are disabled for ${workspace === 'work' ? 'Work' : 'Personal'}. Manual ticket work is still available. Enable providers in Connections to run AI phases.`;
}
function fileAccessFields(project, id = 'run-access') {
  const writable = project?.folderAccess?.mode === 'read-write' && project.folderAccess.path === project.path;
  return `<div class="field"><label for="${id}">Project folder access</label><select id="${id}" name="accessMode" ${!project?.path ? 'disabled' : ''}><option value="inherit">Use project setting · ${writable ? 'Read and write' : 'Read-only'}</option><option value="read-only">Read-only for this run</option><option value="read-write">Read and write for this run</option></select><p class="hint">${project?.path ? `Folder: ${escape(project.path)}. The project setting persists across runs, queues and model changes. Change it in Edit project. Overrides apply only to this attempt.` : 'Configure a project folder for file access.'} Scoping and decision reviews remain read-only.</p></div>`;
}
function workerFields(selected, workspace = state.workspace) {
  selected ??= permitted(workspace).find(provider => state.data.connections[provider]?.available) ?? '';
  return `<div class="form-grid"><div class="field"><label for="run-provider">Worker</label><select id="run-provider" name="provider">${workerOptions(selected, workspace)}</select></div><div class="field"><label for="run-effort">Codex reasoning effort</label><select id="run-effort" name="effort">${options(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'], 'medium', v => v[0].toUpperCase() + v.slice(1))}</select></div></div><details><summary>Model override & usage</summary><div class="field"><label for="run-model">Model ID (optional)</label><input id="run-model" name="model" maxlength="100" placeholder="Use the provider default" autocapitalize="none" spellcheck="false"></div><p class="hint">Codex uses your ChatGPT allowance. DeepSeek is a paid text-only API call with thinking disabled; the Codex effort setting does not apply to it. No provider fallback or automatic retry.</p></details>`;
}
async function planProject(project, values) {
  const input = {
    projectId: project.id,
    brief:
      'Map out this project from its full brief and context. Produce a concise project plan and a small set of reviewable draft tickets.',
    provider: values.provider,
    effort: values.effort || 'medium',
    model: values.model || '',
    paidLimitUsd: values.paidLimitUsd || 0,
    allowEdits: false
  };
  try {
    if (await automationUI.handleSubmit({ id: 'scope-form' }, input, { kind: 'scope', key: '' })) return;
    const run = await api('/api/runs', { ...input, type: 'scope' });
    await refresh();
    runDialog(run.id);
    notify('Project created. Peyton is drafting its plan and tickets for your review.');
  } catch (error) {
    scopeDialog();
    $('#scope-brief').value = input.brief;
    if (values.provider) $('#run-provider').value = values.provider;
    if (values.effort) $('#run-effort').value = values.effort;
    $('#run-model').value = values.model || '';
    $('#scope-api-budget').value = values.paidLimitUsd || 0;
    syncRunOptions();
    showError(
      new Error(
        `Project saved. Planning has not started: ${error.message} Adjust the settings and try again; your project will not be duplicated.`
      )
    );
  }
}
function projectPlanMarkup(project) {
  if (!project) return '';
  const run = state.data.runs.filter(run => run.projectId === project.id && run.type === 'scope').at(-1);
  if (!run) return '';
  return `<section class="project-banner"><div><h2>Project plan & draft tickets</h2><p>${run.status === 'running' ? 'Peyton is mapping out this project. Follow its progress or return later.' : run.status === 'succeeded' ? (run.imported ? 'The reviewed tickets have been imported into this project.' : `${run.result?.tickets?.length ?? 0} draft tickets are ready for your review.`) : 'Planning needs attention. Open the run to review the issue and retry.'}</p></div><button class="button primary" data-action="run" data-id="${run.id}">${run.status === 'running' ? 'View planning progress' : run.status === 'succeeded' && !run.imported ? 'Review plan & tickets' : 'Open project plan'}</button></section>`;
}
function scopeDialog(previous = null) {
  if (!projectsHere().length) return projectDialog();
  const fixedProject = previous
    ? state.data.projects.find(project => project.id === previous.projectId)
    : currentProject(state);
  openDialog(
    'scope',
    '',
    'What would you like to move forward?',
    `<form id="scope-form" action="/api/runs" method="post">${fixedProject ? `<p class="notice">Project: <strong>${escape(fixedProject.name)}</strong>. Draft tickets will belong to this project.</p><input type="hidden" id="scope-project" name="projectId" value="${fixedProject.id}">` : `<div class="field"><label for="scope-project">Project *</label><select id="scope-project" name="projectId">${projectOptions(state.projectId)}</select></div>`}<div class="field"><label for="scope-brief">Describe the outcome *</label><p class="hint" id="scope-help">Peyton will use this project’s brief to propose small tickets. Review and edit the drafts before importing them.</p><textarea id="scope-brief" name="brief" required rows="6" maxlength="12000" autofocus aria-describedby="scope-help" placeholder="I want to…"></textarea></div>${workerFields()}<div class="field"><label for="scope-api-budget">DeepSeek scoping API budget · USD</label><input id="scope-api-budget" name="paidLimitUsd" type="number" min="0" max="10000" step="0.000001" value="0"><p class="hint">Only used for paid scoping. Confirm prices under Spending controls first.</p></div><div class="form-footer"><span class="hint">Read-only scoping. No work is executed.</span><button class="button primary" type="submit" ${state.data.active ? 'disabled' : ''}>Generate draft tickets</button></div></form>`,
    'SCOPE WITH PEYTON'
  );
  if (previous) {
    $('#scope-project').value = previous.projectId;
    $('#scope-brief').value = previous.brief;
    $('#run-provider').value = previous.provider;
    $('#run-effort').value = previous.effort;
    $('#run-model').value = previous.model;
    $('#run-effort').disabled = previous.provider === 'deepseek';
  }
  syncRunOptions();
}
function runControls(run) {
  if (run.type === 'decision')
    return run.status === 'running'
      ? `<button class="button danger" data-action="cancel-run" data-id="${run.id}">Cancel assessment</button>`
      : '';
  const issue = providerIssue(run);
  const running = run.status === 'running';
  if (!issue)
    return running
      ? `<p class="hint">Working… progress is saved locally. You can close this dialog.</p><button class="button danger" data-action="cancel-run" data-id="${escape(run.id)}">Cancel run</button>`
      : '';
  const waiting = waitingFor.get(run.id) === issue.at;
  return `<section class="provider-notice" aria-labelledby="provider-heading-${escape(run.id)}"><h3 id="provider-heading-${escape(run.id)}">${issue.capacity ? 'Model at capacity' : 'Provider reported a problem'}</h3><p class="prewrap">${escape(issue.text)}</p><p class="hint">${running ? `${waiting ? 'You chose to keep waiting. ' : ''}Codex may reconnect within this attempt. The existing 15-minute limit still applies.` : 'This message was reported during the previous attempt.'}</p><div class="actions">${running ? `${waiting ? '<span class="hint">Waiting for the provider…</span>' : `<button class="button" data-action="wait-run" data-id="${escape(run.id)}">Keep waiting</button>`}<button class="button danger" data-action="cancel-run" data-id="${escape(run.id)}">Cancel run</button>` : ''}${run.provider === 'codex' ? `<button class="button primary" data-action="change-model" data-id="${escape(run.id)}">${running ? 'Stop & change model' : 'Choose another model'}</button>` : ''}</div><p class="hint">Changing models opens a review screen. A new attempt starts only when you confirm it.</p></section>`;
}

function updateRetryEfforts(preferred) {
  const model = retryCatalog.find(item => item.model === $('#retry-model')?.value);
  if (!model) return;
  const effort = model.efforts.includes(preferred)
    ? preferred
    : model.efforts.includes(model.defaultEffort)
      ? model.defaultEffort
      : model.efforts[0];
  $('#retry-effort').innerHTML = options(model.efforts, effort, value => value[0].toUpperCase() + value.slice(1));
}

async function prepareModelRetry(runId) {
  await refresh(false);
  let previous = state.data.runs.find(run => run.id === runId);
  const workspace = state.data.projects.find(project => project.id === previous.projectId)?.workspace;
  if (!permitted(workspace).includes(previous.provider))
    throw new Error(
      `${providerName(previous.provider)} is not allowed in ${workspace === 'work' ? 'Work' : 'Personal'}. Update provider permissions in Connections first.`
    );
  if (previous.provider !== 'codex') throw new Error('Model selection is currently available for Codex only.');
  openDialog(
    'model-retry',
    runId,
    'Choose another Codex model',
    '<p id="retry-loading" role="status">Preparing your request…</p><div id="retry-content"></div>',
    'REVIEW A NEW ATTEMPT'
  );
  const stillOpen = () => modal.open && state.dialog?.kind === 'model-retry' && state.dialog.key === runId;
  if (previous.status === 'running') {
    $('#retry-loading').textContent = 'Stopping the current attempt before changing models…';
    try {
      await api(`/api/runs/${runId}/cancel`, {});
    } catch (error) {
      await refresh(false);
      if (state.data.runs.find(run => run.id === runId)?.status === 'running') throw error;
    }
    for (let attempt = 0; attempt < 30; attempt++) {
      await refresh(false);
      previous = state.data.runs.find(run => run.id === runId);
      if (previous.status !== 'running') break;
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    if (!stillOpen()) return;
    if (previous.status === 'running')
      throw new Error('The previous attempt is still stopping. Return to its run record before trying again.');
    if (previous.status === 'succeeded') {
      runDialog(runId);
      return;
    }
  }
  if (!stillOpen()) return;
  $('#retry-loading').textContent = 'Reading the installed Codex model catalog…';
  const catalog = await api('/api/models', undefined, 'GET');
  if (!stillOpen()) return;
  retryCatalog = catalog.models.filter(model => (previous.model ? model.model !== previous.model : !model.isDefault));
  $('#retry-loading').hidden = true;
  if (!retryCatalog.length)
    throw new Error(
      'Codex did not report another compatible model. You can return to the original request and try again later.'
    );
  const ticket = state.data.tickets.find(ticket => ticket.id === previous.ticketId);
  const project = state.data.projects.find(project => project.id === previous.projectId);
  $('#retry-content').innerHTML =
    `<p class="notice">The previous attempt is ${escape(previous.status)} and remains in history. This new attempt uses the current project and ticket context. Review any partial file changes first.</p><form id="model-retry-form" action="/api/runs" method="post"><div class="field"><label for="retry-model">Available Codex model *</label><select id="retry-model" name="model" required><option value="" selected disabled>Select a different model</option>${retryCatalog.map(model => `<option value="${escape(model.model)}">${escape(model.name)}</option>`).join('')}</select><p class="hint">Models shipped with your installed Codex. Availability can change; another model may also be busy.</p></div><div class="field"><label for="retry-effort">Reasoning effort *</label><select id="retry-effort" name="effort" required><option value="" selected disabled>Select a model first</option></select></div>${ticket && previous.type === 'execute' ? fileAccessFields(project, 'retry-access') : ''}<details><summary>Request being retried</summary><p class="prewrap">${escape(previous.type === 'scope' ? previous.brief : `${ticket.title}\nPhase: ${previous.phaseName}\n\n${ticket.requirements}`)}</p></details><div class="form-footer"><button class="button" type="button" data-action="run" data-id="${escape(runId)}">Back to previous attempt</button><button class="button primary" type="submit">Start new attempt</button></div><p class="hint">Uses your existing Codex connection. Peyton does not switch providers or start a paid API fallback.</p></form>`;
  $('#retry-model').focus();
}

function runMarkup(run) {
  const result = run.result;
  return `<article class="run-output"><div class="actions"><span class="badge ${run.status === 'succeeded' ? '' : 'neutral'}">${escape(runOutcome(run))}</span><strong>${escape(run.phaseName)}</strong><span class="hint">${providerName(run.provider)} · ${date(run.startedAt)}</span></div>${runControls(run)}${run.recovery?.kind === 'missing_request' ? '<p class="notice" role="status">Recovered the saved blocked response without another AI call. Verification remains pending. The original invalid-result failure is retained in the recovery receipt.</p>' : ''}${run.error ? `<p class="error">${escape(run.error)}</p>` : ''}${run.report ? `<details open><summary>Automated verification · ${run.report.passed ? 'Passed' : 'Failed'}</summary><p class="hint">No AI call · ${escape(run.report.coverage)} · ${escape(run.report.endedAt)}</p><ul>${run.report.checks.map(check => `<li>${check.passed ? '✓' : '✗'} ${escape(check.name)}${check.error ? `: ${escape(check.error)}` : ''}</li>`).join('')}</ul>${run.report.limitations.map(item => `<p class="hint">${escape(item)}</p>`).join('')}<p class="hint">Tested ${run.report.targets?.files?.length ? 'target' : 'source'} fingerprint: ${escape(run.report.targets?.files?.length ? run.report.targets.sha256 : run.report.source?.files?.length ? run.report.source.sha256 : 'Not configured')}</p><ul>${(run.artifacts ?? []).map(artifact => `<li><a href="/api/runs/${run.id}/artifacts/${artifact.id}/download" download>${escape(artifact.filename)}</a></li>`).join('')}</ul></details>` : ''}${result ? `<p class="prewrap">${escape(result.summary)}</p>${result.deliverables?.length ? `<h3>Deliverables & evidence</h3><ul>${result.deliverables.map(item => `<li class="prewrap">${escape(item)}</li>`).join('')}</ul>` : ''}${result.questions?.length ? `<h3>Questions</h3><ul>${result.questions.map(q => `<li>${escape(q)}</li>`).join('')}</ul>` : ''}` : ''}${run.routing ? `<details><summary>Model selection · ${run.routing.choice === 'recommendation' ? 'Recommendation used' : 'Manual override'}</summary><p>${escape(run.routing.policyVersion)} · ${escape(run.routing.difficulty)} difficulty</p><ul>${run.routing.reasons.map(reason => `<li>${escape(reason)}</li>`).join('')}</ul></details>` : ''}${run.events.length ? `<details><summary>Activity & usage (${run.events.length})</summary><pre>${escape(run.events.map(event => `[${date(event.at)}] ${event.type}: ${event.usage ? JSON.stringify(event.usage) : event.text}`).join('\n\n'))}</pre></details>` : ''}${run.type === 'scope' && result ? `<p class="hint">${result.tickets.length} draft tickets · ${run.imported ? 'Imported' : 'Awaiting your review'}</p>` : ''}<p class="hint">${run.allowEdits ? 'Project edits allowed' : 'Read-only'}${run.model ? ` · ${escape(run.model)}` : run.provider === 'local' ? ' · No model call' : ' · Provider default model'}${run.provider === 'codex' ? ` · ${escape(run.effort)} effort` : ''}</p></article>`;
}
function updateRunView(container, run) {
  const focused = document.activeElement;
  const inside = container.contains(focused);
  const action = inside ? focused.dataset.action : null;
  const expanded = container.querySelector('details')?.open;
  container.innerHTML = runMarkup(run);
  if (expanded && container.querySelector('details')) container.querySelector('details').open = true;
  if (action) container.querySelector(`[data-action="${CSS.escape(action)}"]`)?.focus();
  else if (inside && focused.tagName === 'SUMMARY') container.querySelector('summary')?.focus();
}
function runDialog(runId) {
  const run = state.data.runs.find(r => r.id === runId);
  const review = run.type === 'scope' && run.status === 'succeeded' && !run.imported;
  openDialog(
    'run',
    runId,
    review ? 'A plan for your review' : runName(run),
    `<div id="run-progress">${progressPanel(
      run,
      state.data.tickets.find(t => t.id === run.ticketId)
    )}</div><div id="run-live">${runMarkup(run)}</div>${run.ticketId ? `<div class="form-footer"><button class="button" data-action="ticket" data-id="${escape(run.ticketId)}">Open ticket & questions</button><button class="button" data-action="review" data-id="${escape(run.ticketId)}">Review deliverables</button></div>` : ''}${review ? `<form id="import-form" action="/api/runs/${run.id}/import" method="post"><p class="notice">These are drafts. Edit the requirements, acceptance criteria, and phases below. Importing creates Inbox tickets; it does not start work.</p>${run.result.tickets.map((ticket, index) => `<fieldset class="draft-ticket"><legend>Draft ticket ${index + 1}</legend><div class="field"><label for="draft-title-${index}">Title *</label><input id="draft-title-${index}" name="title-${index}" value="${escape(ticket.title)}" maxlength="200" required></div><div class="field"><label for="draft-requirements-${index}">Requirements</label><textarea id="draft-requirements-${index}" name="requirements-${index}" maxlength="20000">${escape(ticket.requirements)}</textarea></div><div class="field"><label for="draft-acceptance-${index}">Acceptance criteria</label><textarea id="draft-acceptance-${index}" name="acceptance-${index}" maxlength="20000">${escape(ticket.acceptance)}</textarea></div><div class="field"><label for="draft-phases-${index}">Phases · one per line</label><textarea id="draft-phases-${index}" name="phases-${index}" required maxlength="800">${escape(ticket.phases.join('\n'))}</textarea></div></fieldset>`).join('')}<button class="button primary" type="submit">Import ${run.result.tickets.length} tickets into Inbox</button></form>` : ''}`,
    run.type === 'scope' ? 'PROJECT SCOPING' : 'EXECUTION RECORD'
  );
  if (review) draftReviewUI.mount(runId);
  const deleteRun = document.createElement('button');
  deleteRun.type = 'button';
  deleteRun.className = 'button danger';
  deleteRun.dataset.action = 'delete-item';
  deleteRun.dataset.kind = 'runs';
  deleteRun.dataset.id = run.id;
  deleteRun.textContent = 'Delete run record';
  deleteRun.disabled = state.data.active;
  $('.dialog-body').append(deleteRun);
  const context = document.createElement('details');
  context.innerHTML = `<summary>Original request & context</summary><pre>${escape(JSON.stringify({ request: run.brief || run.phaseName, ...run.context }, null, 2))}</pre>`;
  $('.dialog-body').append(context);
  const issue = providerIssue(run);
  if (issue && run.status === 'running')
    queueMicrotask(() => {
      if (state.dialog?.kind === 'run' && state.dialog.key === runId)
        $('#dialog-announcement').textContent =
          `${issue.capacity ? 'Model at capacity.' : 'Provider issue.'} ${issue.text}`;
    });
  if (run.type === 'scope' && ['failed', 'cancelled', 'interrupted'].includes(run.status)) {
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'button';
    retry.dataset.action = 'retry-scope';
    retry.dataset.id = run.id;
    retry.textContent = 'Prepare another scoping run';
    $('.dialog-body').append(retry);
  }
}
function manualPhaseDialog(ticketId) {
  const ticket = state.data.tickets.find(t => t.id === ticketId);
  const phase = ticket.phases.find(p => p.status !== 'completed');
  openDialog(
    'manual',
    ticketId,
    `Complete ${phase.name}`,
    `<form id="manual-form" action="/api/tickets/${ticket.id}/phases/${phase.id}/complete" method="post"><div class="field"><label for="manual-evidence">What was completed and how did you verify it? *</label><textarea id="manual-evidence" name="evidence" rows="6" maxlength="10000" required autofocus></textarea></div><p class="hint">This records your own evidence without an AI run.</p><div class="form-footer"><button class="button" type="button" data-action="ticket" data-id="${escape(ticket.id)}">Back to ticket</button><button class="button primary" type="submit">Complete phase</button></div></form>`,
    code(ticket)
  );
}

document.addEventListener('click', async event => {
  const button = event.target.closest('[data-action]');
  if (!button || button.disabled) return;
  const { action, id: key } = button.dataset;
  try {
    if (await screenshotUI.handleAction(action, key, button)) return;
    if (await ticketControls.handleAction(action, key)) return;
    if (await benchmarkUI.handleAction(action, key)) return;
    if (await automationUI.handleAction(action, key, button)) return;
    if (await trashUI.handleAction(action, key, button)) return;
    if (await icloudUI.handleAction(action, key, button)) return;
    if (await planningUI.handleAction(action, key, button)) return;
    if (await workflowUI.handleAction(action, key, button)) return;
    if (await settingsUI.handleAction(action, key, button)) return;
    if (action === 'close') modal.close();
    else if (action === 'space') changeSpace(key);
    else if (action === 'view') {
      state.view = key;
      if (button.dataset.scope === 'space') {
        state.projectId = '';
        state.search = '';
      }
      renderApp();
    } else if (action === 'all-projects') {
      state.projectId = '';
      state.view = 'projects';
      renderApp();
    } else if (action === 'project') {
      state.projectId = key;
      state.view = 'board';
      renderApp();
    } else if (action === 'connections') {
      state.view = 'connections';
      renderApp();
    } else if (action === 'new-project') projectDialog();
    else if (action === 'edit-project') projectDialog(key);
    else if (action === 'new-ticket') ticketDialog();
    else if (action === 'ticket') ticketDialog(key);
    else if (action === 'scope') scopeDialog();
    else if (action === 'run') runDialog(key);
    else if (action === 'retry-scope') scopeDialog(state.data.runs.find(r => r.id === key));
    else if (action === 'change-model') await prepareModelRetry(key);
    else if (action === 'wait-run') {
      const run = state.data.runs.find(r => r.id === key);
      const issue = providerIssue(run);
      if (run.status !== 'running' || !issue) return;
      waitingFor.set(key, issue.at);
      button.closest('.run-output').outerHTML = runMarkup(run);
      $('#dialog-announcement').textContent =
        'Continuing to wait for the provider. The existing time limit still applies.';
    } else if (action === 'manual-phase') manualPhaseDialog(key);
    else if (action === 'cancel-run') {
      button.disabled = true;
      await api(`/api/runs/${key}/cancel`, {});
      await refresh();
      notify('Cancellation requested. Inspect any partial file changes.');
    }
  } catch (error) {
    showError(error);
    button.disabled = false;
  }
});

document.addEventListener('change', event => {
  screenshotUI.handleChange(event);
  planningUI.handleChange(event);
  workflowUI.handleChange(event);
  if (event.target.id === 'space-select') changeSpace(event.target.value);
  if (event.target.id === 'retry-model') updateRetryEfforts();
  if (event.target.id === 'project-filter') {
    state.projectId = event.target.value;
    renderApp();
  }
  if (event.target.id === 'run-provider') syncRunOptions();
  if (event.target.id === 'execution-mode') {
    const ticket = state.data.tickets.find(t => t.id === state.dialog?.key),
      phase = ticket?.phases.find(p => p.status !== 'completed');
    const button = event.target.form?.querySelector('button[type="submit"]');
    if (button)
      button.textContent = `Start ${phase?.name || 'next phase'} & ${event.target.value === 'one' ? 'pause' : 'follow plan'}`;
  }
});
document.addEventListener('paste', event => screenshotUI.handlePaste(event));
document.addEventListener('drop', event => screenshotUI.handleDrop(event));
document.addEventListener('dragover', event => {
  if (event.target.closest('[data-screenshot-zone]')) event.preventDefault();
});
document.addEventListener('input', event => {
  if (event.target.id === 'review-feedback') event.target.setCustomValidity('');
  if (event.target.id !== 'ticket-search') return;
  const position = event.target.selectionStart;
  state.search = event.target.value;
  renderApp();
  const input = $('#ticket-search');
  input.focus();
  // Search inputs do not expose setSelectionRange in every browser.
  try {
    input.setSelectionRange(position, position);
  } catch {
    /* Native caret is sufficient. */
  }
});

document.addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.target;
  const button = event.submitter;
  const values = Object.fromEntries(new FormData(form));
  const dialog = { ...state.dialog };
  if (form.dataset.submitting) return;
  form.dataset.submitting = 'true';
  if (button) button.disabled = true;
  if ($('#dialog-error')) $('#dialog-error').hidden = true;
  try {
    if (await screenshotUI.handleSubmit(form, values)) return;
    if (await ticketControls.handleSubmit(form, values, dialog)) return;
    if (await benchmarkUI.handleSubmit(form, values)) return;
    if (await automationUI.handleSubmit(form, values, dialog)) return;
    if (await trashUI.handleSubmit(form, values, dialog)) return;
    if (await icloudUI.handleSubmit(form, values, dialog)) return;
    if (await planningUI.handleSubmit(form, values, dialog)) return;
    if (await workflowUI.handleSubmit(form, values, dialog, button)) return;
    if (await settingsUI.handleSubmit(form, values, dialog)) return;
    if (form.id === 'project-form') {
      const project = await api(
        dialog.key ? `/api/projects/${dialog.key}` : '/api/projects',
        {
          ...values,
          documentation: planningUI.documentationValues(values),
          testProfile: values.testProfileJSON?.trim() ? JSON.parse(values.testProfileJSON) : null,
          context: planningUI.contextValues(values),
          expectedUpdatedAt: dialog.expectedUpdatedAt,
          workspace: state.workspace
        },
        dialog.key ? 'PATCH' : 'POST'
      );
      state.projectId = project.id;
      state.view = 'board';
      await refresh();
      modal.close();
      notify(dialog.key ? 'Project context saved.' : 'Project created. Add a ticket or scope an idea.');
    } else if (form.id === 'ticket-form') {
      const names = values.phases
        .split('\n')
        .map(s => s.trim())
        .filter(Boolean);
      const ticket = state.data.tickets.find(t => t.id === dialog.key);
      const body = { ...values, phases: names, expectedUpdatedAt: dialog.expectedUpdatedAt };
      if (ticket && JSON.stringify(names) === JSON.stringify(ticket.phases.map(p => p.name))) delete body.phases;
      if (
        ticket &&
        (body.requirements.trim() !== ticket.requirements ||
          body.acceptance.trim() !== ticket.acceptance ||
          body.phases)
      )
        delete body.status;
      const result = await api(ticket ? `/api/tickets/${ticket.id}` : '/api/tickets', body, ticket ? 'PATCH' : 'POST');
      await refresh();
      ticketDialog(result.id);
      notify(ticket ? 'Ticket saved.' : 'Ticket created.');
    } else if (form.id === 'scope-form') {
      const run = await api('/api/runs', {
        ...values,
        type: form.id === 'scope-form' ? 'scope' : 'execute',
        ...(dialog.kind === 'ticket' ? { ticketId: dialog.key } : {}),
        ...(values.accessMode ? { accessMode: values.accessMode } : { allowEdits: values.allowEdits === 'on' })
      });
      await refresh();
      runDialog(run.id);
      notify('Run started. You can follow its progress here.');
    } else if (form.id === 'model-retry-form') {
      const previous = state.data.runs.find(r => r.id === dialog.key);
      const run = await api('/api/runs', {
        type: previous.type,
        decisionReviewId: previous.decisionReviewId,
        projectId: previous.projectId,
        ticketId: previous.ticketId,
        brief: previous.brief,
        provider: 'codex',
        model: values.model,
        effort: values.effort,
        allowEdits: values.allowEdits === 'on',
        retryOf: previous.id
      });
      await refresh();
      runDialog(run.id);
      notify('New attempt started with your selected model.');
    } else if (form.id === 'import-form') {
      const run = state.data.runs.find(r => r.id === dialog.key);
      const payload = draftReviewUI.payload(form);
      const tickets = payload.tickets;
      await api(`/api/runs/${run.id}/import`, payload);
      state.view = 'board';
      state.projectId = run.projectId;
      await refresh();
      modal.close();
      notify(`${tickets.length} tickets imported. Nothing has started automatically.`);
    } else if (form.dataset.form === 'answer') {
      await api(`/api/tickets/${dialog.key}/questions/${form.dataset.id}`, values);
      await refresh();
      ticketDialog(dialog.key);
      notify('Answer saved. Peyton’s assessment is queued; execution remains paused until review.');
    } else if (form.id === 'note-form') {
      await api(`/api/tickets/${dialog.key}/notes`, values);
      await refresh();
      ticketDialog(dialog.key);
      notify('Decision saved. Peyton’s assessment is queued.');
    } else if (form.id === 'manual-form') {
      await api(form.getAttribute('action'), values);
      await refresh();
      ticketDialog(dialog.key);
      notify('Phase completed with your evidence.');
    }
  } catch (error) {
    showError(error);
  } finally {
    delete form.dataset.submitting;
    if (button?.isConnected) {
      button.disabled = form.id === 'import-form' && !draftReviewUI.ready(form);
      syncRunOptions();
    }
  }
});

// Only the read-only progress content changes. Forms, focus, and controls stay mounted.
function updateProgressPanels() {
  if (!state.data || !modal.open) return;
  for (const panel of modal.querySelectorAll('[data-run-progress]')) {
    const run = state.data.runs.find(run => run.id === panel.dataset.runProgress);
    if (!run) continue;
    const ticket = state.data.tickets.find(ticket => ticket.id === run.ticketId);
    const progress = runProgress(run, Date.now(), ticket);
    const signature = JSON.stringify([
      run.status,
      run.events.length,
      run.events.at(-1),
      ticket?.updatedAt,
      progress.quiet,
      progressDisconnected
    ]);
    if (panel.dataset.signature !== signature) {
      panel.querySelector('[data-progress-content]').innerHTML = progressContent(run, ticket, {
        disconnected: progressDisconnected
      });
      panel.dataset.signature = signature;
      const announcement = `${progressDisconnected && run.status === 'running' ? 'Connection to Peyton lost' : progress.status}. ${progress.current?.type === 'command_execution' && progress.current.status === 'in_progress' ? 'Running command.' : ''}`;
      if (panel.dataset.announcement && panel.dataset.announcement !== announcement)
        $('#dialog-announcement').textContent = announcement;
      panel.dataset.announcement = announcement;
    }
    panel.querySelector('[data-progress-elapsed]').textContent = progress.elapsed;
    panel.querySelector('[data-progress-age]').textContent = progress.lastActivity;
    const cancel = panel.querySelector('[data-progress-cancel]');
    cancel.hidden = run.status !== 'running';
    cancel.disabled = progressDisconnected;
  }
}
setInterval(updateProgressPanels, 1000);

async function poll() {
  try {
    const old = state.data;
    const wasActive = old?.active;
    await refresh(false);
    progressDisconnected = false;
    const dialogTable = {
      ticket: 'tickets',
      manual: 'tickets',
      'ticket-plan': 'tickets',
      'deliverable-review': 'tickets',
      project: 'projects',
      run: 'runs',
      'model-retry': 'runs',
      'convert-capture': 'captures',
      'create-project-from-idea': 'captures',
      'decision-approval': 'tickets',
      'project-knowledge': 'tickets'
    }[state.dialog?.kind];
    if (
      modal.open &&
      dialogTable &&
      state.dialog.key &&
      !state.data[dialogTable].some(item => item.id === state.dialog.key)
    ) {
      modal.close();
      notify('This item was moved to Trash. Restore it there to continue.');
    }
    workflowUI.onPoll();
    const signature = JSON.stringify([
      state.data.benchmarks,
      state.data.queue,
      state.data.queueSettings,
      state.data.notifications,
      state.data.spending,
      state.data.billingRates,
      state.data.trash,
      state.data.icloud,
      state.data.backups,
      state.data.projects,
      state.data.captures,
      state.data.tickets.map(t => [t.id, t.updatedAt]),
      state.data.providerPolicies,
      state.data.runs.map(r => [r.id, r.status, r.events.length, r.events.at(-1)?.at])
    ]);
    if (signature !== state.lastRunSignature) {
      const focused = document.activeElement;
      // Avoid replacing page controls while the user is typing or navigating with a keyboard.
      if (!$('#main').contains(focused) || modal.open) renderApp();
      if (modal.open && state.dialog?.kind === 'run') {
        const run = state.data.runs.find(r => r.id === state.dialog.key);
        const previous = old?.runs.find(r => r.id === run.id);
        if (previous?.status === 'running' && run.status !== 'running' && run.type === 'scope') runDialog(run.id);
        else if ($('#run-live') && !$('#import-form')) {
          const issue = providerIssue(run);
          if (issue?.at !== providerIssue(previous ?? {})?.at && issue)
            $('#dialog-announcement').textContent =
              `${issue.capacity ? 'Model at capacity.' : 'Provider issue.'} ${issue.text}`;
          updateRunView($('#run-live'), run);
        }
      } else if (modal.open && state.dialog?.kind === 'ticket') {
        const ticketId = state.dialog.key;
        if ($('#ticket-automation') && !$('#ticket-automation').contains(document.activeElement))
          $('#ticket-automation').innerHTML = automationUI.ticketSummary(
            state.data.tickets.find(t => t.id === ticketId)
          );
        const history = $('[data-ticket-section="runs"]');
        if (history && !history.contains(document.activeElement))
          $('#ticket-runs').innerHTML =
            state.data.runs
              .filter(r => r.ticketId === ticketId)
              .toReversed()
              .map(runMarkup)
              .join('') || '<p class="hint">No runs yet.</p>';
        ticketControls.update(state.data.tickets.find(t => t.id === ticketId));
        if (
          JSON.stringify(old?.tickets) !== JSON.stringify(state.data.tickets) ||
          JSON.stringify(old?.projects) !== JSON.stringify(state.data.projects)
        )
          $('#ticket-refresh').hidden = false;
      }
      state.lastRunSignature = signature;
    }
    updateProgressPanels();
    if (wasActive && !state.data.active) {
      if (modal.open) $('#dialog-announcement').textContent = 'Run finished. Review its output and any questions.';
      else notify('Run finished. Review its output and any questions.');
    }
    if (modal.open) syncRunOptions();
  } catch {
    progressDisconnected = true;
    updateProgressPanels();
    if (modal.open) syncRunOptions(); /* Preserve local form input while reconnecting. */
  }
}

// The server pushes a notice over /api/events whenever the workspace changes;
// each notice triggers one refresh. Without a live connection the board falls
// back to polling. A slow poll continues regardless, as a safety net.
const updates = { timer: 0, running: false, again: false, live: false };
function schedulePoll(delay) {
  clearTimeout(updates.timer);
  updates.timer = setTimeout(runPoll, delay);
}
async function runPoll() {
  if (updates.running) {
    updates.again = true;
    return;
  }
  updates.running = true;
  try {
    await poll();
  } finally {
    updates.running = false;
    if (updates.again) {
      updates.again = false;
      schedulePoll(0);
    } else schedulePoll(updates.live ? 30000 : state.data?.active ? 1500 : 5000);
  }
}
function listenForChanges() {
  if (typeof EventSource !== 'function') return;
  const source = new EventSource('/api/events');
  source.addEventListener('open', () => {
    updates.live = true;
  });
  source.addEventListener('change', () => {
    updates.live = true;
    schedulePoll(0);
  });
  // EventSource reconnects by itself; poll in the meantime.
  source.addEventListener('error', () => {
    if (!updates.live) return;
    updates.live = false;
    schedulePoll(1500);
  });
}

try {
  await refresh();
  listenForChanges();
  runPoll();
} catch (error) {
  $('#main').innerHTML =
    `<div class="error" role="alert">Could not open Peyton. ${escape(error.message)} Reload after checking the server.</div>`;
}
