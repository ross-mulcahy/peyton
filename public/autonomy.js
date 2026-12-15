import { html } from './html.js';

// Mirrors lib/autonomy.mjs (test/autonomy.test.mjs keeps the two in step).
export const autonomyLevels = [
  { id: 'L0', label: 'L0 · Ask', summary: 'Run one phase, then pause for you before the next.', available: true },
  {
    id: 'L1',
    label: 'L1 · Continue',
    summary:
      'Run a started ticket through its phases, checks, repairs and review. Apply routine continuation decisions and reuse exact saved permissions automatically; ask you for genuine choices or additional authority.',
    available: true
  },
  {
    id: 'L2',
    label: 'L2 · Ticket autopilot',
    summary:
      'Tickets that pass Peyton’s own checks and the independent review unblock the tickets that depend on them, and Peyton applies its own low-risk decision reviews. You still accept every ticket.',
    available: true
  },
  {
    id: 'L3',
    label: 'L3 · Project autopilot',
    summary:
      'L2, plus: once you import the scoped tickets (or press Start), Peyton runs every open ticket in dependency order within a time and token cap, skips tickets that need you or wait on something outside Peyton while independent tickets keep running, parks confirmed local test failures in separate ticket copies, stops for shared or unknown failures or when nothing else can run, and finishes with a report for your batch review.',
    available: true
  }
];
export const projectAutonomy = project =>
  autonomyLevels.some(level => level.id === project?.autonomy) ? project.autonomy : 'L1';

/** The autonomy field in the project form. */
export function autonomyField(project) {
  const selected = projectAutonomy(project);
  return html`<div class="field">
      <label for="project-autonomy">Autonomy</label>
      <p class="hint" id="autonomy-help">How much Peyton may do on this project without asking you. New permissions, paid work beyond your allowance, scope changes, questions, real-service confirmation and final acceptance always wait for you.</p>
      <select id="project-autonomy" name="autonomy" aria-describedby="autonomy-help">${autonomyLevels.map(
        level =>
          html`<option value="${level.id}" ${level.id === selected ? 'selected' : ''} ${level.available ? '' : 'disabled'}>${level.label}${level.available ? '' : ' · coming soon'}</option>`
      )}</select>
      <ul class="hint">${autonomyLevels.map(level => html`<li><strong>${level.label}</strong>: ${level.summary}</li>`)}</ul>
    </div>`;
}

const waitingLabels = {
  owner: 'Needs you',
  external: 'Blocked outside Peyton',
  prerequisite: 'Waiting on a prerequisite'
};

/** Project autopilot status, controls and the last report, shown on an L3 project's board. */
export function autopilotBanner(project, data) {
  if (projectAutonomy(project) !== 'L3') return '';
  const run = (data.autopilot ?? []).find(item => item.projectId === project.id);
  const running = run?.status === 'running';
  const report = run?.report;
  const verified = report?.tickets.filter(ticket => ticket.verified).length ?? 0;
  const status = running
    ? 'Running'
    : run?.status === 'finished'
      ? `${verified} of ${report?.tickets.length ?? 0} verified · awaiting your acceptance`
      : run?.status === 'stopped'
        ? `Stopped · ${run.waiting?.length ?? 0} ${run.waiting?.length === 1 ? 'ticket' : 'tickets'} waiting`
        : 'Not started';
  return html`<section class="autopilot-compact" aria-labelledby="autopilot-heading"><div class="toolbar"><div><h2 id="autopilot-heading">Project autopilot</h2><p class="hint">${status}</p></div>${running ? html`<button class="button" type="button" data-action="autopilot-stop" data-id="${project.id}">Stop autopilot</button>` : html`<button class="button" type="button" data-action="autopilot-start" data-id="${project.id}">${run ? 'Start again' : 'Start autopilot'}</button>`}</div><details><summary>Autopilot details${run?.waiting?.length ? ` · ${run.waiting.length} waiting` : ''}</summary><p class="prewrap">${run?.stopReason || (running ? `Running since ${new Date(run.startedAt).toLocaleString()}. Caps: ${run.limits.maxMinutes} min and ${run.limits.maxTokens.toLocaleString()} tokens.` : 'Start runs open tickets in dependency order within a time and token cap. New permissions, spending gates and final acceptance still wait for you.')}</p>${run?.waiting?.length > 0 && html`<ul>${run.waiting.map(item => html`<li><strong>${item.title}</strong> · ${waitingLabels[item.on] ?? 'Waiting'}: ${item.reason}</li>`)}</ul>`}${report && html`<p>${report.minutes} min · ${report.tokens.toLocaleString()} tokens</p><ul>${report.tickets.map(ticket => html`<li>${ticket.title} · ${ticket.verified ? 'Verified by Peyton' : ticket.status === 'done' ? 'Accepted' : 'Not verified'}</li>`)}</ul>`}</details></section>`;
}
