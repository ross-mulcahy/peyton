import { providerDisplay } from './provider-display.js';
import { syncModelOverride } from './worker-access.js';
export function createPlanningUI({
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
}) {
  const efforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
  const allowed = workspace => state.data.providerPolicies?.[workspace] ?? ['codex', 'deepseek'];
  const blocked = ticket => {
    const pending = [...(ticket.dependencies ?? [])],
      seen = new Set(),
      result = [];
    while (pending.length) {
      const key = pending.pop();
      if (seen.has(key)) continue;
      seen.add(key);
      const other = state.data.tickets.find(t => t.id === key);
      if (!other || other.status !== 'done') result.push(other ?? { id: key, title: 'Missing prerequisite' });
      if (other) pending.push(...(other.dependencies ?? []));
    }
    return result;
  };
  const assignmentLabel = (ticket, phase) => {
    const value = phase.assignment ?? {},
      provider = value.provider ?? ticket.provider;
    if (provider === 'manual') return 'You · manual';
    return `${value.provider === 'manual' ? 'You · manual' : providerName(provider)}${value.provider === null || value.provider === undefined ? ' · ticket default' : ''}${value.model ? ` · ${value.model}` : ' · default model'}${provider === 'codex' ? ` · ${value.effort ?? 'medium'} effort` : ''}`;
  };
  const field = (key, label, value, limit = 12000) =>
    `<div class="field"><label for="project-${key}">${label}</label><textarea id="project-${key}" name="${key}" ${key === 'decision-text' ? 'required' : ''} rows="3" maxlength="${limit}">${escape(value)}</textarea></div>`;
  const contextFields = project =>
    `<details ${project ? '' : 'open'}><summary>Goals, constraints & reference notes</summary><p class="hint">Included in scoping and every ticket phase. Reference URLs are passed as notes; Peyton does not fetch them automatically. Only add information allowed for this workspace’s providers.</p>${field('goals', 'Goals & success measures', project?.context?.goals)}${field('constraints', 'Constraints & conventions', project?.context?.constraints)}${field('references', 'Reference notes & links', project?.context?.references)}</details><details><summary>Context7 library documentation</summary><p class="hint">Optional: up to two technical questions. Only these library names, versions and questions go to Context7. Avoid private information. Enable this Space in Connections first. Save context before fetching. Workers reuse fresh cache only; missing or expired docs are omitted until you fetch again.</p>${[
      0, 1
    ]
      .map(i => {
        const d = project?.documentation?.[i] ?? {};
        return `<fieldset><legend>Library question ${i + 1}</legend><div class="field"><label for="doc-library-${i}">Library name</label><input id="doc-library-${i}" name="doc-library-${i}" maxlength="100" value="${escape(d.library)}"></div><div class="field"><label for="doc-version-${i}">Version (optional)</label><input id="doc-version-${i}" name="doc-version-${i}" maxlength="40" value="${escape(d.version)}"></div><div class="field"><label for="doc-query-${i}">Technical documentation question</label><textarea id="doc-query-${i}" name="doc-query-${i}" maxlength="500" rows="2">${escape(d.query)}</textarea></div></fieldset>`;
      })
      .join(
        ''
      )}${project?.id ? `<button class="button" type="button" data-action="fetch-project-docs" data-id="${escape(project.id)}">Fetch project docs · up to 2 requests</button>` : ''}</details><details><summary>Automated test profile</summary>${project?.testProfile?.ticketIds?.length ? `<p class="notice">Checks apply only to: ${project.testProfile.ticketIds.map(id => escape(state.data.tickets.find(t => t.id === id)?.title || 'Selected ticket')).join(', ')}.</p>` : ''}<div class="actions"><button class="button" type="button" data-action="browser-setup">Check browser setup</button>${project?.id ? `<button class="button" type="button" data-action="load-test-plan" data-id="${escape(project.id)}">Load generated test plan</button>` : ''}</div><p class="hint">Peyton can prepare browser checks in this project folder. Load the generated plan, review it and save project context to apply it.</p><p class="hint">Optional JSON profile. Tests run without AI calls, using sandboxed local commands, isolated Chrome against loopback/static pages, or an app-owned native smoke mode. The project needs saved write access for outputs. Enable autoVerify to use this profile for queued Verify phases. completePhaseOnPass opts into completing that phase when the configured checks pass; keep false where manual acceptance remains.</p><div class="field"><label for="project-test-profile">Test profile JSON</label><textarea id="project-test-profile" name="testProfileJSON" rows="10" maxlength="20000" spellcheck="false">${escape(project?.testProfile ? JSON.stringify(project.testProfile, null, 2) : '')}</textarea></div></details>`;
  const contextValues = values =>
    Object.fromEntries(['goals', 'constraints', 'references'].map(key => [key, values[key] ?? '']));
  function permissionsMarkup(project) {
    const grants = project.permissions ?? [];
    return `<section aria-labelledby="project-permissions-heading"><h2 id="project-permissions-heading">Project permissions</h2><p class="hint">Approved once for this project; inherited by its tickets. Save any context edits above before changing permissions. Folder access is managed above. These permissions do not store credentials, create a login session, or add automation tools. Space rules and spending controls still apply.</p>${
      grants.length
        ? grants
            .toReversed()
            .map(g => {
              const active = g.status === 'approved' && g.projectPath === (project.path || '');
              return `<article class="panel"><h3>${escape(g.resource)}</h3><p>${escape(g.capability.replaceAll('-', ' '))} · <strong>${active ? 'Approved' : g.status === 'revoked' ? 'Revoked' : 'Inactive · project folder changed'}</strong></p><p>Allowed: ${escape(g.actions.join('; '))}</p><p class="prewrap">Limits: ${escape(g.limits)}</p>${active ? `<form data-form="revoke-permission" data-id="${g.id}" action="/api/projects/${project.id}/permissions/${g.id}" method="post"><button type="submit" class="button danger" ${state.data.active ? 'disabled' : ''}>Revoke permission</button></form>` : ''}</article>`;
            })
            .join('')
        : '<p>No additional project permissions approved.</p>'
    }<details><summary>Approve a project capability</summary><form id="project-permission-form" action="/api/projects/${project.id}/permissions" method="post" aria-labelledby="new-permission-heading"><h3 id="new-permission-heading">Approve a specific resource and actions</h3><div class="field"><label for="permission-capability">Capability</label><select id="permission-capability" name="capability"><option value="app-testing">Launch and test an app or website</option><option value="authenticated-testing">Test an authenticated external connection</option><option value="external-changes">Make specific external changes</option></select></div><div class="field"><label for="permission-resource">Resource (required)</label><input id="permission-resource" name="resource" maxlength="200" required aria-describedby="permission-help"><p id="permission-help" class="hint">Name the app, site or connection. Do not enter credentials or tokens.</p></div><div class="field"><label for="permission-actions">Permitted actions · one per line (required)</label><textarea id="permission-actions" name="actions" required rows="3" maxlength="1400"></textarea></div><div class="field"><label for="permission-limits">Limits and excluded actions (required)</label><textarea id="permission-limits" name="limits" required rows="3" maxlength="2000"></textarea></div><p class="notice">Approval applies to this project's current folder and future tickets. Broader actions require another approval. Review the resource, actions and limits before approving.</p><button type="submit" class="button primary" ${state.data.active ? 'disabled' : ''}>Approve for this project</button></form></details></section>`;
  }
  function decisionsMarkup(project) {
    const decisions = project.decisions ?? [];
    const current = decisions.filter(d => !decisions.some(other => other.supersedes === d.id));
    return `<section aria-labelledby="project-decisions-heading"><h2 id="project-decisions-heading">Project decisions</h2><p class="hint">Current decisions guide all tickets. Replacing a decision preserves the original and uses the replacement for future runs. Save any context edits above before recording a decision.</p>${
      decisions.length
        ? decisions
            .toReversed()
            .map(
              d =>
                `<article class="panel"><p><strong>${current.some(item => item.id === d.id) ? 'Current' : 'Replaced'}</strong> · ${escape(new Date(d.createdAt).toLocaleString())}</p><p class="prewrap">${escape(d.text)}</p>${d.rationale ? `<p class="prewrap">Why: ${escape(d.rationale)}</p>` : ''}</article>`
            )
            .join('')
        : '<p class="hint">No project decisions recorded.</p>'
    }<form id="project-decision-form" action="/api/projects/${project.id}/decisions" method="post" aria-labelledby="new-decision-heading"><h3 id="new-decision-heading">Record a decision</h3>${field('decision-text', 'Decision *', '', 4000)}${field('decision-rationale', 'Why this decision?', '', 4000)}<div class="field"><label for="decision-supersedes">Replaces</label><select id="decision-supersedes" name="supersedes"><option value="">New decision</option>${current.map(d => `<option value="${escape(d.id)}">${escape(d.text.slice(0, 100))}</option>`).join('')}</select></div><button class="button" type="submit" ${state.data.active ? 'disabled' : ''}>Record project decision</button></form></section>`;
  }
  function ticketSummary(ticket) {
    const prerequisites = (ticket.dependencies ?? [])
      .map(key => state.data.tickets.find(t => t.id === key))
      .filter(Boolean);
    const dependents = state.data.tickets.filter(t => t.dependencies?.includes(ticket.id));
    const waiting = blocked(ticket);
    return `<section aria-labelledby="ticket-plan-heading"><div class="toolbar"><h2 id="ticket-plan-heading">Dependencies & assignments</h2><button class="button" type="button" data-action="ticket-plan" data-id="${ticket.id}" ${state.data.runs.some(run => run.ticketId === ticket.id && run.status === 'running') ? 'disabled' : ''}>${ticket.baseline ? 'Change workers' : 'Edit plan'}</button></div>${waiting.length ? `<p class="notice">Waiting for acceptance: ${waiting.map(item => escape(item.title)).join(', ')}. AI runs and manual completion stay blocked.</p>` : '<p class="hint">No outstanding prerequisites. Work starts only when you choose to run a phase.</p>'}${prerequisites.length ? `<h3>Requires</h3><div class="dependency-links">${prerequisites.map(other => `<button class="button" type="button" data-action="ticket" data-id="${other.id}">${escape(code(other))} · ${escape(other.title)} · ${other.status === 'done' ? 'Accepted' : 'Waiting'}</button>`).join('')}</div>` : ''}${dependents.length ? `<h3>Needed by</h3><div class="dependency-links">${dependents.map(other => `<button class="button" type="button" data-action="ticket" data-id="${other.id}">${escape(other.title)}</button>`).join('')}</div>` : ''}<button class="text-button" type="button" data-action="edit-project" data-id="${ticket.projectId}">View project context & decisions</button></section>`;
  }
  function planDialog(key) {
    const ticket = state.data.tickets.find(t => t.id === key);
    const candidates = state.data.tickets.filter(t => t.projectId === ticket.projectId && t.id !== ticket.id);
    const providers = allowed(ticket.workspace);
    openDialog(
      'ticket-plan',
      key,
      `Plan: ${ticket.title}`,
      `<form id="ticket-plan-form" action="/api/tickets/${key}/planning" method="post" aria-labelledby="plan-dependencies-heading"><fieldset ${ticket.baseline ? 'disabled' : ''}><legend id="plan-dependencies-heading">Prerequisite tickets</legend><p class="hint">${ticket.baseline ? 'This ticket is baselined, so its prerequisites are locked. Propose changes in Questions & decisions. You can still change who runs its remaining phases below; the change is recorded and keeps the baseline.' : 'Choose tickets in this project that must be accepted before this work can start. Cycles are rejected. Reopening a prerequisite blocks future work again.'}</p><div class="dependency-options">${candidates.length ? candidates.map(t => `<div class="checkbox"><input id="dependency-${t.id}" name="dependencies" type="checkbox" value="${t.id}" ${(ticket.dependencies ?? []).includes(t.id) ? 'checked' : ''}><label for="dependency-${t.id}">${escape(code(t))} · ${escape(t.title)} · ${t.status === 'done' ? 'Accepted' : 'Waiting'}</label></div>`).join('') : '<p class="hint">Create another ticket in this project to add a dependency.</p>'}</div></fieldset><h2>Per-phase assignments</h2><button class="button" type="button" data-action="phase-recommendations" data-id="${key}" data-target="plan">Review model recommendations</button><div id="phase-recommendations" role="region" aria-label="Phase recommendations"></div><p class="hint">Save a provider, model ID, and effort for each phase. You can override these for an individual AI run. Inherit uses the ticket’s default worker. Execution inherits the saved project-folder access setting; each run can override it. Completed phases retain their assignments.</p>${ticket.phases
        .map((phase, index) => {
          const value = phase.assignment ?? {},
            provider = value.provider ?? '';
          return `<fieldset data-phase-id="${phase.id}" class="assignment-fieldset" ${phase.status === 'completed' ? 'disabled' : ''}><legend>${index + 1}. ${escape(phase.name)}${phase.status === 'completed' ? ' · Completed' : ''}</legend><div class="form-grid"><div class="field"><label for="phase-provider-${phase.id}">Worker</label><select id="phase-provider-${phase.id}" name="provider-${phase.id}" data-phase-provider><option value="" ${!provider ? 'selected' : ''}>Inherit ticket default (${providerName(ticket.provider)})</option><option value="manual" ${provider === 'manual' ? 'selected' : ''}>You · manual</option>${provider && provider !== 'manual' && !providers.includes(provider) ? `<option value="${escape(provider)}" selected disabled>${providerName(provider)} · not allowed</option>` : ''}${providers.map(item => `<option value="${item}" ${item === provider ? 'selected' : ''}>${providerName(item)}</option>`).join('')}</select></div><div class="field"><label for="phase-effort-${phase.id}">Codex reasoning effort</label><select id="phase-effort-${phase.id}" name="effort-${phase.id}">${efforts.map(e => `<option value="${e}" ${e === (value.effort ?? 'medium') ? 'selected' : ''}>${e}</option>`).join('')}</select></div></div><div class="field"><label for="phase-model-${phase.id}">Model ID (optional)</label><input id="phase-model-${phase.id}" name="model-${phase.id}" value="${escape(value.model)}" maxlength="100" autocapitalize="none" spellcheck="false" placeholder="Provider default"></div></fieldset>`;
        })
        .join(
          ''
        )}<p class="hint">Claude can edit and test code with read and write access. DeepSeek supports text tasks. Provider permissions are enforced separately for Work and Personal. Model availability is checked by the provider when run.</p><div class="form-footer"><button class="button" type="button" data-action="ticket" data-id="${key}">Back to ticket</button><button class="button primary" type="submit">Save plan</button></div></form>`,
      code(ticket)
    );
    state.dialog.expectedUpdatedAt = ticket.updatedAt;
    syncAssignments();
  }
  function recommendationMarkup(rec, target, ticket) {
    const selection = rec.selection;
    const next = ticket.phases.find(p => p.status !== 'completed');
    const canApply =
      selection &&
      rec.status === 'recommended' &&
      (target === 'plan' || (next?.id === rec.phaseId && document.querySelector('#execute-form')));
    return `<details class="panel phase-recommendation" data-rec-phase="${escape(rec.phaseId)}" ${next?.id === rec.phaseId ? 'open' : ''}><summary>${escape(ticket.phases.find(p => p.id === rec.phaseId)?.name)} · ${selection ? 'Recommended' : escape(rec.status)}</summary>${selection ? `<p><strong>${providerName(selection.provider)} · ${escape(selection.model)}${providerDisplay(selection.provider).reasoningEffort ? ` · ${escape(selection.effort)} effort` : providerDisplay(selection.provider).textOnly ? ' · text only' : ' · coding available'}</strong></p>` : ''}<p class="hint">Rules-based recommendation · ${escape(rec.difficulty)} difficulty · ${escape(rec.policyVersion)}</p><ul>${rec.reasons.map(r => `<li>${escape(r)}</li>`).join('')}</ul>${rec.warnings.map(w => `<p class="hint">${escape(w)}</p>`).join('')}${canApply ? `<button type="button" class="button" data-action="apply-phase-recommendation" data-id="${escape(ticket.id)}" data-phase="${escape(rec.phaseId)}" data-target="${target}">${target === 'plan' ? 'Use in plan fields' : 'Use for next run'}</button>` : ''}</details>`;
  }
  let loaded = null;
  async function loadRecommendations(key, target, button) {
    button.disabled = true;
    try {
      const data = await api(`/api/tickets/${key}/recommendations`, undefined, 'GET');
      if (state.dialog?.key !== key || state.dialog.kind !== (target === 'plan' ? 'ticket-plan' : 'ticket')) return;
      const ticket = state.data.tickets.find(t => t.id === key);
      if (ticket.updatedAt !== data.updatedAt)
        throw new Error('Ticket changed. Reopen it before reviewing recommendations.');
      loaded = { ...data, target };
      const container = document.getElementById('phase-recommendations');
      container.innerHTML = `<p class="hint">Recommendations do not save assignments or start work. Manual overrides remain available. No extra AI call is used.</p>${data.recommendations.map(rec => recommendationMarkup(rec, target, ticket)).join('')}`;
      notify('Phase recommendations ready. Nothing has started.');
    } finally {
      button.disabled = false;
    }
  }
  function syncAssignments() {
    const ticket = state.data.tickets.find(t => t.id === state.dialog?.key);
    if (!ticket) return;
    document.querySelectorAll('[data-phase-provider]').forEach(select => {
      const phaseId = select.closest('fieldset').dataset.phaseId;
      const provider = select.value || ticket.provider;
      $(`#phase-effort-${phaseId}`).disabled = !providerDisplay(provider).reasoningEffort;
      const model = $(`#phase-model-${phaseId}`);
      model.disabled = provider === 'manual';
      syncModelOverride(model, provider);
    });
  }
  async function handleSubmit(form, values, dialog) {
    if (form.id === 'project-permission-form' || form.dataset.form === 'revoke-permission') {
      const project = state.data.projects.find(p => p.id === dialog.key);
      const revoking = form.dataset.form === 'revoke-permission';
      await api(
        `/api/projects/${project.id}/permissions${revoking ? '/' + form.dataset.id : ''}`,
        revoking
          ? { action: 'revoke', expectedUpdatedAt: project.updatedAt }
          : {
              ...values,
              approve: true,
              actions: values.actions
                .split('\n')
                .map(s => s.trim())
                .filter(Boolean),
              expectedUpdatedAt: project.updatedAt
            }
      );
      await refresh();
      projectDialog(project.id);
      notify(revoking ? 'Project permission revoked.' : 'Permission approved for this project’s tickets.');
      return true;
    }
    if (form.id === 'ticket-plan-form') {
      const ticket = state.data.tickets.find(t => t.id === dialog.key);
      await api(form.getAttribute('action'), {
        expectedUpdatedAt: dialog.expectedUpdatedAt,
        ...(ticket.baseline ? {} : { dependencies: new FormData(form).getAll('dependencies') }),
        assignments: ticket.phases
          .filter(phase => phase.status !== 'completed')
          .map(phase => ({
            phaseId: phase.id,
            provider: values[`provider-${phase.id}`] || null,
            model: values[`model-${phase.id}`] ?? phase.assignment?.model ?? '',
            effort: values[`effort-${phase.id}`] ?? phase.assignment?.effort ?? 'medium'
          }))
      });
      await refresh();
      ticketDialog(ticket.id);
      notify('Dependencies and phase assignments saved. Nothing started.');
      return true;
    }
    if (form.id === 'project-decision-form') {
      await api(form.getAttribute('action'), {
        text: values['decision-text'],
        rationale: values['decision-rationale'],
        supersedes: values.supersedes
      });
      await refresh();
      projectDialog(dialog.key);
      notify('Project decision recorded for future runs.');
      return true;
    }
    return false;
  }
  return {
    blocked,
    assignmentLabel,
    contextFields,
    contextValues,
    documentationValues: values =>
      [0, 1]
        .map(i => ({
          library: values[`doc-library-${i}`]?.trim() || '',
          version: values[`doc-version-${i}`]?.trim() || '',
          query: values[`doc-query-${i}`]?.trim() || ''
        }))
        .filter(d => d.library || d.version || d.query),
    decisionsMarkup,
    permissionsMarkup,
    ticketSummary,
    handleSubmit,
    handleChange(event) {
      if (event.target.matches('[data-phase-provider]')) syncAssignments();
    },
    async handleAction(action, key, button) {
      if (action === 'fetch-project-docs') {
        const result = await api(`/api/projects/${key}/documentation`, {});
        await refresh();
        openDialog(
          'documentation',
          key,
          'Project documentation ready',
          `<p role="status">${escape(result.message)}</p>${result.documents.map(d => `<section class="panel"><h2>${escape(d.request.library)}</h2><p>${escape(d.request.query)}</p><p class="hint">${d.cache === 'hit' ? 'Reused cache' : 'Fetched from Context7'} · expires ${escape(new Date(d.expiresAt).toLocaleString())} · served version ${escape(d.version.served || 'unspecified')} (${escape(d.version.status)})</p>${d.snippets.map(s => `<h3>${escape(s.title || 'Documentation excerpt')}</h3><p class="prewrap">${escape(s.content)}</p>${s.source ? `<a href="${escape(s.source)}" target="_blank" rel="noopener noreferrer">Documentation source</a>` : ''}`).join('')}</section>`).join('')}`
        );
        return true;
      }
      if (action === 'browser-setup') {
        const status = await api('/api/verification/browser-setup', undefined, 'GET');
        notify(status.message);
        return true;
      }
      if (action === 'load-test-plan') {
        const result = await api(`/api/projects/${key}/test-profile/preview`, {});
        $('#project-test-profile').value = JSON.stringify(result.profile, null, 2);
        notify('Generated checks loaded. Save project context to apply them.');
        return true;
      }
      if (action === 'phase-recommendations') {
        await loadRecommendations(key, button.dataset.target, button);
        return true;
      }
      if (action === 'apply-phase-recommendation') {
        const rec =
          loaded?.ticketId === key &&
          loaded.target === button.dataset.target &&
          loaded.recommendations.find(r => r.phaseId === button.dataset.phase);
        if (!rec?.selection) throw new Error('Load current recommendations first.');
        const selection = rec.selection;
        if (loaded.updatedAt !== state.data.tickets.find(t => t.id === key)?.updatedAt)
          throw new Error('Ticket changed. Reload recommendations.');
        if (
          !allowed(state.data.tickets.find(t => t.id === key).workspace).includes(selection.provider) ||
          !state.data.connections[selection.provider]?.available
        )
          throw new Error('Provider permissions or connection changed. Reload recommendations.');
        const target = button.dataset.target;
        if (target === 'plan') {
          $(`#phase-provider-${rec.phaseId}`).value = selection.provider;
          syncAssignments();
          $(`#phase-model-${rec.phaseId}`).value = selection.model;
          $(`#phase-effort-${rec.phaseId}`).value = selection.effort;
        } else {
          $('#run-provider').value = selection.provider;
          $('#run-provider').dispatchEvent(new Event('change', { bubbles: true }));
          $('#run-model').value = selection.model;
          $('#run-effort').value = selection.effort;
          let marker = document.querySelector('#execute-form [name="recommendationPhaseId"]');
          if (!marker) {
            marker = document.createElement('input');
            marker.type = 'hidden';
            marker.name = 'recommendationPhaseId';
            $('#execute-form').append(marker);
          }
          marker.value = rec.phaseId;
          $('#run-provider').focus();
        }
        notify(
          target === 'plan'
            ? 'Recommendation filled in. Adjust any fields, then Save plan.'
            : 'Recommendation filled in. Adjust any fields, then Run. Paid approval and edit permissions still apply.'
        );
        return true;
      }
      if (action !== 'ticket-plan') return false;
      planDialog(key);
      return true;
    }
  };
}
