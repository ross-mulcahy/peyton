import { html } from './html.js';

const statuses = {
  off: 'Off',
  watching: 'Monitoring',
  healthy: 'Last check passed',
  suspect: 'Investigating a failed check',
  unavailable: 'Unavailable',
  rolled_back: 'Rolled back',
  blocked: 'Blocked',
  repairing: 'Follow-up started',
  paused: 'Paused',
  waiting: 'Waiting',
  checking: 'Checking',
  delivered: 'Follow-up delivered'
};

const limits =
  'Peyton checks the delivered app while idle and can repair repeated failures. It can start one automatic build per 24 hours across all versions of this project. Each uses your subscription with a budget of 20 minutes and 2 million tokens.';

export function careOption() {
  return html`<label class="checkbox"><input type="checkbox" name="care" checked aria-describedby="care-limits">Maintain this app after delivery</label>
    <p class="hint" id="care-limits">${limits}</p>`;
}

export function createGoalCare({ state, api, refresh, openDialog, modal, notify }) {
  function careFor(project, mission) {
    if (
      state.workspace !== 'personal' ||
      project?.workspace !== state.workspace ||
      !project.goalSelfHosted ||
      !project.goalProject ||
      project.restoredAt ||
      project.deletedAt ||
      mission?.status !== 'finished' ||
      mission.projectId !== project.id ||
      !mission.delivery?.hash
    )
      return;
    return state.data.goalCare?.[project.id];
  }

  function view(project, mission) {
    const care = careFor(project, mission);
    if (!care) return;
    const { enabled, status, checkedAt, detail, remaining, briefPending, followUpId } = care;
    const next =
      followUpId &&
      state.data.projects.find(
        p =>
          p.id === followUpId && p.previousProjectId === project.id && p.workspace === project.workspace && !p.deletedAt
      );
    const checked = Number.isFinite(Date.parse(checkedAt)) && new Date(checkedAt).toLocaleString();
    const toggle = enabled ? 'Pause maintenance' : status === 'paused' ? 'Resume maintenance' : 'Enable maintenance';
    return html`<p><strong>Maintenance · ${statuses[status] ?? 'Unknown'}</strong>${checked && html` · Last checked ${checked}`}</p>
      ${detail && html`<p class="prewrap">${detail}</p>`}
      ${next && html`<p>Follow-up · ${next.name}</p>`}
      <p class="hint">${enabled ? (remaining ? 'One automatic build available.' : 'Automatic build limit reached for this 24-hour period.') : limits}${briefPending && ' Improvement queued.'}</p>
      ${
        care.history?.length > 0 &&
        html`<details><summary>Maintenance history</summary><ul>${care.history
          .slice()
          .reverse()
          .map(event => html`<li>${new Date(event.at).toLocaleString()} · ${event.detail}</li>`)}</ul></details>`
      }
      <div class="actions">
        ${enabled && !briefPending && !care.inFlight && html`<button type="button" class="button" data-action="care-plan" data-id="${project.id}">Plan improvement</button>`}
        <button type="button" class="text-button" data-action="${enabled ? 'care-pause' : 'care-enable'}" data-id="${project.id}">${toggle}</button>
      </div>`;
  }

  function current(key, action) {
    const project = state.data.projects.find(p => p.id === key);
    const care = careFor(
      project,
      state.data.autopilot?.find(m => m.projectId === key)
    );
    if (
      !care ||
      care.enabled !== (action !== 'care-enable') ||
      (action === 'care-plan' && (care.briefPending || care.inFlight))
    )
      throw Error('Refresh this project to see its current maintenance status.');
    return project;
  }

  async function handle(action, key) {
    if (!['care-enable', 'care-pause', 'care-plan'].includes(action)) return false;
    const project = current(key, action);
    if (action === 'care-plan') {
      openDialog(
        action,
        key,
        'Plan improvement',
        String(html`<form id="goal-care-form">
        <div class="field"><label for="care-brief">What should Peyton improve next?</label><textarea id="care-brief" name="brief" rows="4" maxlength="1000" required autofocus aria-describedby="care-budget"></textarea></div>
        <p class="hint" id="care-budget">Queue a single improvement for this version. ${limits} Keep credentials and private data out of your request.</p>
        <div class="form-footer"><button type="submit" class="button primary">Queue improvement</button></div>
      </form>`),
        project.name
      );
    } else {
      const enabled = action === 'care-enable';
      await api('/api/goals/care', { projectId: key, enabled });
      await refresh();
      notify(
        enabled
          ? 'Automatic maintenance enabled.'
          : 'Maintenance paused. Running builds continue and queued improvements are kept.'
      );
    }
    return true;
  }

  async function submit(form, values, dialog) {
    if (form.id !== 'goal-care-form') return false;
    if (dialog.kind !== 'care-plan' || state.dialog?.kind !== dialog.kind || state.dialog.key !== dialog.key)
      throw Error('Reopen the improvement form for this project.');
    current(dialog.key, dialog.kind);
    const brief = values.brief?.trim();
    if (!brief || brief.length > 1000) throw Error('Describe the improvement in 1 to 1,000 characters.');
    await api('/api/goals/care', { projectId: dialog.key, enabled: true, brief });
    if (state.dialog?.kind === dialog.kind && state.dialog.key === dialog.key) modal.close();
    await refresh();
    notify('Improvement queued.');
    return true;
  }
  return { view, handle, submit };
}
