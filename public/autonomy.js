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
    summary: 'After you import the scoped tickets, Peyton runs the whole project and stops on the first gate.',
    available: false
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
