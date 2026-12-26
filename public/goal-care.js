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

const roadmapLimits =
  'Peyton chooses up to three features per cycle and builds them within the maintenance allowance. One subscription planning turn per 24 hours can use up to 3 minutes and 100,000 tokens.';
const renewalLimits =
  'When the queue clears, Peyton plans another cycle. If planning fails or finds no work, the wait between attempts grows to a maximum of seven days.';
const roadmapStates = {
  off: 'Off',
  pending: 'Waiting to plan',
  planning: 'Planning features',
  planned: 'Priorities set',
  building: 'Building a feature',
  complete: 'Planning cycle complete',
  unavailable: 'Plan unavailable'
};
const outcomes = {
  started: 'Started',
  dismissed: 'Dismissed',
  retired: 'Retired after reassessment',
  overlap: 'Skipped possible duplicate',
  verified: 'Delivery verified',
  unconfirmed: 'Outcome unconfirmed'
};

const maxRequests = 5;

function date(value) {
  return Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString() : '';
}

function canEdit(care) {
  return care.enabled && !care.inFlight && care.roadmapStatus !== 'planning';
}

function canQueue(care) {
  return canEdit(care) && (care.briefCount == null ? !care.briefPending : care.briefCount < maxRequests);
}

function canRenew(care) {
  return (
    canEdit(care) &&
    care.roadmap &&
    ['complete', 'unavailable'].includes(care.roadmapStatus) &&
    care.roadmapRemaining === 1 &&
    !care.backlog?.some(item => item.kind === 'feature')
  );
}

function canSetRenewal(care) {
  return canEdit(care) && care.roadmap === true && typeof care.continuous === 'boolean';
}

function comparison(status, changePp) {
  if (status === 'inconclusive') return 'Inconclusive';
  const label = { improved: 'Improved', stable: 'Stable', declined: 'Declined' };
  if (!Object.hasOwn(label, status) || !Number.isFinite(changePp)) return 'Gathering evidence';
  return html`${label[status]} · ${changePp > 0 && '+'}${changePp} percentage ${Math.abs(changePp) === 1 ? 'point' : 'points'}`;
}

function saveCounts(label, sample) {
  if (!sample) return;
  const { succeeded, attempts, conflicts, days } = sample;
  return html`<li>${label} · ${succeeded} of ${attempts} saves succeeded · ${conflicts} ${conflicts === 1 ? 'conflict' : 'conflicts'} · ${days} active ${days === 1 ? 'day' : 'days'}</li>`;
}

function productEvidence({ productSignal, productOutcome }) {
  const saves = productSignal?.metric === 'saveSuccess' && productSignal.current ? productSignal : null;
  if (!saves && !productOutcome) return;
  return html`<details>
    <summary>Save success · ${saves ? comparison(saves.signal, saves.changePp) : 'Last feature outcome'}</summary>
    ${
      saves &&
      html`<ul>${saveCounts('Current release', saves.current)}${saveCounts('Previous release', saves.previous)}</ul>
    ${saves.signal === 'insufficient' && html`<p class="hint">A comparison needs at least five save attempts on each release.</p>`}`
    }
    ${productOutcome && html`<p>Latest feature measured · <strong>${productOutcome.title}</strong> · ${comparison(productOutcome.status, productOutcome.changePp)}</p>`}
    <p class="hint">Peyton counts successful saves, conflicts and full storage across the signed-in app. A rate change alone cannot show whether a particular feature caused it.</p>
  </details>`;
}

function allowance({ enabled, remaining, incidentRemaining }) {
  if (!enabled) return limits;
  const maintenance = remaining ? 'One maintenance build available.' : 'Maintenance build limit reached.';
  if (incidentRemaining == null) return maintenance;
  return html`Rolling 24 hours · ${maintenance} ${incidentRemaining ? 'One production repair available.' : 'Production repair limit reached.'}`;
}

function backlogView(project, care) {
  const { backlog } = care;
  if (!backlog?.length) return;
  const editable = canEdit(care);
  return html`<details>
    <summary>Backlog · ${backlog.length} queued · ${backlog[0].title}</summary>
    <p class="hint">Peyton handles incidents first, then your requests in order, then quality improvements${care.roadmap && ' and finally new features'}.</p>
    ${editable && backlog.some(item => item.kind === 'quality') && html`<p class="hint">Dismissing a quality improvement keeps Peyton from queuing it again.</p>`}
    <ol>${backlog.map(
      item => html`<li>${item.kind === 'feature' && html`<span class="badge neutral">Feature · Priority ${item.priority}</span> `}<strong>${item.title}</strong> · ${item.reason} ${date(item.queuedAt)}
        ${item.kind === 'feature' && item.acceptance && html`<p><strong>Success criteria</strong> · ${item.acceptance}</p>`}
        ${item.kind === 'feature' && item.target === 'saveSuccess' && html`<p><strong>Target</strong> · Increase the share of successful saves.</p>`}
        ${editable && html`<button type="button" class="text-button" data-action="care-dismiss" data-id="${project.id}:${item.id}" aria-label="Dismiss ${item.title}">Dismiss</button>`}
      </li>`
    )}</ol>
  </details>`;
}

function featureRoadmap(project, care) {
  if (typeof care.roadmap !== 'boolean') return;
  const { roadmap, roadmapStatus, roadmapUsage, roadmapArchive = [] } = care;
  const last = roadmapArchive.at(-1);
  const status = !care.enabled && roadmap ? 'Paused' : (roadmapStates[roadmapStatus] ?? 'Off');
  return html`<details>
    <summary>Feature roadmap · ${status}${roadmap && care.enabled && care.continuous && ' · Auto-renewal on'}${last && html` · ${outcomes[last.status]} · ${last.title}`}</summary>
    <p class="hint">${roadmapLimits}</p>
    ${roadmap && care.continuous && html`<p class="hint">${renewalLimits}</p>`}
    ${care.cycleCount > 0 && html`<p>Planning cycles · ${care.cycleCount}</p>`}
    ${care.roadmapAt && html`<p>Last planning turn · ${date(care.roadmapAt)}${Number.isSafeInteger(roadmapUsage) && html` · ${roadmapUsage.toLocaleString()} tokens`}</p>`}
    ${
      roadmap &&
      care.enabled &&
      (care.continuous && date(care.renewAt)
        ? html`<p>Next automatic cycle eligible from ${date(care.renewAt)}</p>`
        : care.roadmapRemaining === 0 &&
          html`<p class="hint">The planning allowance renews 24 hours after the last turn.</p>`)
    }
    ${
      last &&
      html`<p class="hint">A verified delivery passed the browser journey and added test coverage.</p>
      <ul>${roadmapArchive.toReversed().map(item => html`<li>${date(item.at)} · <strong>${item.title}</strong> · ${outcomes[item.status]}</li>`)}</ul>`
    }
    ${
      canEdit(care) &&
      html`<div class="actions">
      ${canRenew(care) && html`<button type="button" class="button" data-action="care-renew" data-id="${project.id}">Plan next features</button>`}
      ${canSetRenewal(care) && html`<button type="button" class="text-button" data-action="${care.continuous ? 'care-continuous-off' : 'care-continuous-on'}" data-id="${project.id}">${care.continuous ? 'Turn off auto-renewal' : 'Renew roadmap automatically'}</button>`}
      <button type="button" class="text-button" data-action="${roadmap ? 'care-roadmap-off' : 'care-roadmap-on'}" data-id="${project.id}">${roadmap ? 'Stop roadmap and clear pending features' : 'Enable feature roadmap'}</button>
    </div>`
    }
  </details>`;
}

export function careOption() {
  return html`<label class="checkbox"><input type="checkbox" name="care" checked aria-describedby="care-limits">Maintain this app after delivery</label>
    <p class="hint" id="care-limits">${limits}</p>
    <label class="checkbox"><input type="checkbox" name="roadmap" checked aria-describedby="roadmap-limits">Plan and build new features automatically</label>
    <p class="hint" id="roadmap-limits">${roadmapLimits}</p>
    <label class="checkbox"><input type="checkbox" name="continuous" checked aria-describedby="continuous-limits">Renew roadmap automatically</label>
    <p class="hint" id="continuous-limits">${renewalLimits}</p>`;
}

export function createGoalCare({ state, api, refresh, openDialog, modal, notify }) {
  function careFor(project, mission) {
    if (
      state.workspace !== 'personal' ||
      project?.workspace !== state.workspace ||
      !project.goalSelfHosted ||
      !project.goalProject ||
      project.goalHandedOff ||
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
      ${productEvidence(care)}
      ${featureRoadmap(project, care)}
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
      (action === 'care-dismiss' && (!canEdit(care) || !dismiss || !care.backlog?.some(item => item.id === dismiss))) ||
      (action === 'care-renew' && !canRenew(care)) ||
      (action === 'care-continuous-on' && (!canSetRenewal(care) || care.continuous)) ||
      (action === 'care-continuous-off' && (!canSetRenewal(care) || !care.continuous)) ||
      (action === 'care-roadmap-on' && (!canEdit(care) || care.roadmap !== false)) ||
      (action === 'care-roadmap-off' && (!canEdit(care) || care.roadmap !== true))
    )
      throw Error('Refresh this project to see its current maintenance status.');
    return { project, care };
  }

  async function handle(action, key) {
    const renewal = action === 'care-continuous-on' || action === 'care-continuous-off';
    const planning = renewal || ['care-roadmap-on', 'care-roadmap-off', 'care-renew'].includes(action);
    if (!planning && !['care-enable', 'care-pause', 'care-plan', 'care-dismiss'].includes(action)) return false;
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
    if (planning) {
      const roadmap = action !== 'care-roadmap-off';
      await api('/api/goals/care', {
        projectId: key,
        enabled: true,
        roadmap,
        ...(renewal && { continuous: action === 'care-continuous-on' }),
        ...(action === 'care-renew' && { renew: true })
      });
      await refresh();
      if (renewal)
        notify(
          action === 'care-continuous-on'
            ? 'Automatic renewal enabled.'
            : 'Automatic renewal off. Queued work continues.'
        );
      else notify(roadmap ? 'Feature planning queued.' : 'Roadmap stopped. Maintenance remains enabled.');
    } else if (action === 'care-plan') {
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
