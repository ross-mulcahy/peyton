import { html } from './html.js';

// Mirrors lib/autonomy.mjs (test/autonomy.test.mjs keeps the two in step).
export const autonomyLevels = [
  { id: 'L0', label: 'L0 · Ask', summary: 'Run one phase, then pause for you before the next.', available: true },
  {
    id: 'L1',
    label: 'L1 · Continue',
    summary:
      'Run a started ticket through its assigned phases, Peyton’s checks, fix attempts and independent review, pausing at every gate.',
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
      'L2, plus: once you import the scoped tickets (or press Start), Peyton runs every open ticket in dependency order within a time and token cap, skips tickets that need you or wait on something outside Peyton while independent tickets keep running, stops when nothing else can run or a run fails, and finishes with a report for your batch review.',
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
  return html`<section class="project-banner" aria-labelledby="autopilot-heading">
      <div>
        <h2 id="autopilot-heading">Project autopilot</h2>
        <p>${
          running
            ? `Running since ${new Date(run.startedAt).toLocaleString()} · caps ${run.limits.maxMinutes} min and ${run.limits.maxTokens.toLocaleString()} tokens. Tickets that need you are skipped while independent tickets keep running; Peyton stops when nothing else can run or a run fails.`
            : run?.status === 'stopped'
              ? `Stopped: ${run.stopReason}`
              : run?.status === 'finished'
                ? `Finished: ${verified} of ${report.tickets.length} tickets verified by Peyton, ${report.minutes} min, ${report.tokens.toLocaleString()} tokens. Review and accept them, prerequisites first.`
                : 'Start runs every open ticket in dependency order. Importing reviewed draft tickets starts it too.'
        }</p>
        ${
          run?.status !== 'finished' &&
          run?.waiting?.length > 0 &&
          html`<h3>Waiting</h3>
            <ul>
              ${run.waiting.map(item => html`<li><strong>${item.title}</strong> · ${waitingLabels[item.on] ?? 'Waiting'}: ${item.reason}</li>`)}
            </ul>`
        }
        ${
          report &&
          html`<ul>${report.tickets.map(
            ticket =>
              html`<li>${ticket.title} · ${ticket.verified ? 'Verified by Peyton' : ticket.status === 'done' ? 'Accepted' : 'Not verified'}${ticket.followUps ? ` · ${ticket.followUps} reviewer follow-up(s)` : ''}</li>`
          )}</ul>`
        }
      </div>
      ${
        running
          ? html`<button class="button" type="button" data-action="autopilot-stop" data-id="${project.id}">Stop autopilot</button>`
          : html`<button class="button primary" type="button" data-action="autopilot-start" data-id="${project.id}">${run ? 'Start again' : 'Start autopilot'}</button>`
      }
    </section>`;
}
