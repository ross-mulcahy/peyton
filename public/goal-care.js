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

const recovery = {
  incident: 'Production failure confirmed. Recovery takes priority over improvements.',
  verifying: 'Checking the repair in production. Two successful checks are required.',
  resolved: 'The repaired release passed both production checks.',
  held: 'The repair failed preflight checks. Deployment is on hold.'
};

const limits =
  'Peyton checks the app while idle and plans improvements from repeated failures and gaps in test coverage. Across all versions it can start one maintenance build and one separate production repair per 24 hours. Each uses your subscription with a budget of 20 minutes and 2 million tokens.';

const maxRequests = 5;

function date(value) {
  return Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString() : '';
}

function canQueue(care) {
  return (
    care.enabled && !care.inFlight && (care.briefCount == null ? !care.briefPending : care.briefCount < maxRequests)
  );
}

function allowance({ enabled, remaining, incidentRemaining }) {
  if (!enabled) return limits;
  const maintenance = remaining ? 'One maintenance build available.' : 'Maintenance build limit reached.';
  if (incidentRemaining == null) return maintenance;
  return html`Rolling 24 hours · ${maintenance} ${incidentRemaining ? 'One production repair available.' : 'Production repair limit reached.'}`;
}

function backlogView(project, care) {
  const { backlog, enabled, inFlight } = care;
  if (!backlog?.length) return;
  return html`<details>
    <summary>Backlog · ${backlog.length} queued · ${backlog[0].title}</summary>
    <p class="hint">Peyton handles incidents first, then your requests in order, then quality improvements.</p>
    ${enabled && !inFlight && backlog.some(item => item.kind === 'quality') && html`<p class="hint">Dismissing a quality improvement keeps Peyton from queuing it again.</p>`}
    <ol>${backlog.map(
      item => html`<li><strong>${item.title}</strong> · ${item.reason} ${date(item.queuedAt)}
        ${enabled && !inFlight && html`<button type="button" class="text-button" data-action="care-dismiss" data-id="${project.id}:${item.id}" aria-label="Dismiss ${item.title}">Dismiss</button>`}
      </li>`
    )}</ol>
  </details>`;
}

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
    const { enabled, status, checkedAt, detail, briefPending, followUpId, recoveryPhase } = care;
    const next =
      followUpId &&
      state.data.projects.find(
        p =>
          p.id === followUpId && p.previousProjectId === project.id && p.workspace === project.workspace && !p.deletedAt
      );
    const checked = date(checkedAt);
    const toggle = enabled ? 'Pause maintenance' : status === 'paused' ? 'Resume maintenance' : 'Enable maintenance';
    return html`<section class="home-item" aria-label="Maintenance for ${project.name}">
      <p><strong>Maintenance · ${statuses[status] ?? 'Unknown'}</strong>${checked && html` · Last checked ${checked}`}</p>
      ${Object.hasOwn(recovery, recoveryPhase) && html`<p><span class="badge${recoveryPhase !== 'resolved' && ' neutral'}">Production recovery</span> ${recovery[recoveryPhase]}</p>`}
      ${detail && html`<p class="prewrap">${detail}</p>`}
      ${next && html`<p>Follow-up · ${next.name}</p>`}
      <p class="hint">${allowance(care)}${briefPending && !care.backlog?.length && ' Improvement queued.'}</p>
      ${backlogView(project, care)}
      ${enabled && care.briefCount >= maxRequests && html`<p class="hint">All ${maxRequests} request slots are full.</p>`}
      ${
        care.history?.length > 0 &&
        html`<details><summary>Maintenance history</summary><ul>${care.history
          .slice()
          .reverse()
          .map(event => html`<li>${date(event.at)} · ${event.detail}</li>`)}</ul></details>`
      }
      <div class="actions">
        ${canQueue(care) && html`<button type="button" class="button" data-action="care-plan" data-id="${project.id}">Plan improvement</button>`}
        <button type="button" class="text-button" data-action="${enabled ? 'care-pause' : 'care-enable'}" data-id="${project.id}">${toggle}</button>
      </div>
    </section>`;
  }

  function current(key, action, dismiss) {
    const project = state.data.projects.find(p => p.id === key);
    const care = careFor(
      project,
      state.data.autopilot?.find(m => m.projectId === key)
    );
    if (
      !care ||
      care.enabled !== (action !== 'care-enable') ||
      (action === 'care-plan' && !canQueue(care)) ||
      (action === 'care-dismiss' && (care.inFlight || !dismiss || !care.backlog?.some(item => item.id === dismiss)))
    )
      throw Error('Refresh this project to see its current maintenance status.');
    return { project, care };
  }

  async function handle(action, key) {
    if (!['care-enable', 'care-pause', 'care-plan', 'care-dismiss'].includes(action)) return false;
    if (action === 'care-dismiss') {
      const split = typeof key === 'string' ? key.indexOf(':') : -1;
      if (split < 1) throw Error('Refresh this project to see its current maintenance status.');
      const projectId = key.slice(0, split);
      const dismiss = key.slice(split + 1);
      current(projectId, action, dismiss);
      await api('/api/goals/care', { projectId, enabled: true, dismiss });
      await refresh();
      notify('Removed from the backlog.');
      return true;
    }
    const { project, care } = current(key, action);
    if (action === 'care-plan') {
      openDialog(
        action,
        key,
        'Plan improvement',
        String(html`<form id="goal-care-form">
        <div class="field"><label for="care-brief">What should Peyton improve next?</label><textarea id="care-brief" name="brief" rows="4" maxlength="1000" required autofocus aria-describedby="care-budget"></textarea></div>
        <p class="hint" id="care-budget">${care.briefCount ?? 0} of ${maxRequests} requests queued. Peyton works through them in order after production repairs. ${limits} Keep credentials and private data out of your request.</p>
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
    const { care } = current(dialog.key, dialog.kind);
    const brief = values.brief?.trim();
    if (!brief || brief.length > 1000) throw Error('Describe the improvement in 1 to 1,000 characters.');
    await api('/api/goals/care', {
      projectId: dialog.key,
      enabled: true,
      brief,
      ...(care.briefCount > 0 && { append: true })
    });
    if (state.dialog?.kind === dialog.kind && state.dialog.key === dialog.key) modal.close();
    await refresh();
    notify('Improvement queued.');
    return true;
  }
  return { view, handle, submit };
}
