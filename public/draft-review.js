import { html } from './html.js';
import { providerDisplay } from './provider-display.js';
import { mountRiskFirst } from './risk-first.js';
export function createDraftReviewUI({ state, $, api, escape, providerName }) {
  let current = null;
  function drafts(form) {
    return [...form.querySelectorAll('.draft-ticket')].map((_, i) => ({
      title: form.elements[`title-${i}`].value.trim(),
      requirements: form.elements[`requirements-${i}`].value.trim(),
      acceptance: form.elements[`acceptance-${i}`].value.trim(),
      ...(form.elements[`riskFirst-${i}`]?.value.trim()
        ? { riskFirst: form.elements[`riskFirst-${i}`].value.trim() }
        : {}),
      phases: form.elements[`phases-${i}`].value
        .split('\n')
        .map(s => s.trim())
        .filter(Boolean)
    }));
  }
  function fields(row, selection) {
    const { ticketIndex: i, phaseIndex: j } = row.dataset;
    const prefix = `draft-assignment-${i}-${j}`;
    const provider = selection?.provider || 'manual';
    const info = providerDisplay(provider);
    const models = info.metered
      ? [{ model: current.preview[provider + 'Model'] }]
      : provider === 'codex'
        ? current.preview.models
        : [];
    const model = models.find(m => m.model === selection?.model) ?? models.find(m => m.isDefault) ?? models[0];
    const efforts =
      provider === 'codex'
        ? (model?.efforts ?? [])
        : info.metered && info.reasoningEffort
          ? ['low', 'medium', 'high']
          : ['medium'];
    const effort = efforts.includes(selection?.effort)
      ? selection.effort
      : efforts.includes('medium')
        ? 'medium'
        : efforts[0];
    return `<div class="form-grid"><div class="field"><label for="${prefix}-provider">Worker</label><select id="${prefix}-provider" data-draft-provider name="assignment-provider-${i}-${j}"><option value="manual" ${provider === 'manual' ? 'selected' : ''}>You · manual</option>${current.preview.providers.map(p => `<option value="${p}" ${provider === p ? 'selected' : ''}>${providerName(p)}</option>`).join('')}</select></div><div class="field"><label for="${prefix}-effort">Codex effort</label><select id="${prefix}-effort" data-draft-effort name="assignment-effort-${i}-${j}" ${!info.reasoningEffort ? 'disabled' : ''}>${efforts.map(e => `<option value="${escape(e)}" ${effort === e ? 'selected' : ''}>${escape(e)}</option>`).join('')}</select></div></div><div class="field"><label for="${prefix}-model">Model</label><select id="${prefix}-model" data-draft-model name="assignment-model-${i}-${j}" ${provider === 'manual' ? 'disabled' : ''}>${models.length ? models.map(m => `<option value="${escape(m.model)}" ${m.model === model?.model ? 'selected' : ''}>${escape(m.model)}</option>`).join('') : '<option value="">No model available</option>'}</select></div>${info.textOnly ? '<p class="hint">Paid text-only API. No folder or command access. A ticket budget and paid approval are required before execution.</p>' : info.toolLoop ? html`<p class="hint">Claude can edit and test in a project folder with read and write access. Read-only phases use one text call. Each paid phase needs a ticket budget and approval.</p>` : info.metered && info.localFiles ? '<p class="hint">Paid per token with your OpenRouter key, in the Codex sandbox. A ticket budget, paid approval and a spending limit on the key are required.</p>' : ''}`;
  }
  function render(preview, form) {
    preview.tickets.forEach((ticket, i) => {
      const container = form.querySelector(`[data-draft-assignments="${i}"]`);
      container.innerHTML = `<h3>Phase assignments</h3>${ticket.recommendations.map(rec => `<fieldset data-draft-phase data-ticket-index="${i}" data-phase-index="${rec.phaseIndex}"><legend>${escape(rec.name)}</legend><p class="hint">${rec.selection ? `Recommended: ${providerName(rec.selection.provider)} · ${escape(rec.selection.model)}${providerDisplay(rec.selection.provider).reasoningEffort ? ` · ${escape(rec.selection.effort)} effort` : providerDisplay(rec.selection.provider).textOnly ? ' · text only' : ' · coding available'}` : 'No suitable AI recommendation · assigned to you for review'}</p><details><summary>Why this assignment?</summary><p class="hint">${escape(rec.policyVersion)} · ${escape(rec.difficulty)} difficulty · local rules</p><ul>${rec.reasons.map(reason => `<li>${escape(reason)}</li>`).join('')}</ul>${rec.warnings.map(warning => `<p class="hint">${escape(warning)}</p>`).join('')}</details><div data-draft-fields></div></fieldset>`).join('')}`;
      container.querySelectorAll('[data-draft-phase]').forEach((row, j) => {
        row.querySelector('[data-draft-fields]').innerHTML = fields(row, ticket.recommendations[j].selection);
      });
    });
  }
  async function load(form, runId) {
    const input = drafts(form),
      key = JSON.stringify(input);
    current = { form, runId, key, preview: null, stale: true, loading: true };
    const request = current;
    const submit = form.querySelector('button[type="submit"]');
    submit.disabled = true;
    form.querySelectorAll('[data-draft-phase]').forEach(row => {
      row.disabled = true;
    });
    const reload = form.querySelector('[data-draft-refresh]');
    reload.disabled = true;
    const status = form.querySelector('[data-draft-status]');
    status.textContent = 'Preparing model and effort recommendations… No AI call is needed.';
    try {
      const preview = await api(`/api/runs/${runId}/draft-recommendations`, { tickets: input });
      if (current !== request || !form.isConnected) return;
      if (key !== JSON.stringify(drafts(form))) {
        status.textContent =
          'Drafts changed while recommendations loaded. Refresh to review assignments for the updated plan.';
        return;
      }
      current.preview = preview;
      current.stale = false;
      render(preview, form);
      status.textContent =
        state.data.runs.find(r => r.id === runId)?.context?.project?.autonomy === 'L3'
          ? 'Review the assignments. Importing starts autopilot under the project limits.'
          : 'Recommended assignments are ready. Review or override each phase before importing. Importing starts no work and authorizes no spending.';
      submit.disabled = false;
    } catch (error) {
      if (current === request && form.isConnected)
        status.textContent = `Recommendations could not be prepared: ${error.message} Your draft edits are preserved. Refresh to try again.`;
    } finally {
      if (current === request && form.isConnected) {
        current.loading = false;
        reload.disabled = false;
      }
    }
  }
  function mount(runId) {
    const form = $('#import-form');
    if (!form) return;
    const header = document.createElement('div');
    header.innerHTML =
      '<p data-draft-status role="status"></p><button class="button" type="button" data-draft-refresh>Refresh recommendations & reset assignments</button><p class="hint">Editing ticket scope or phase names requires a refresh. Refreshing replaces assignment overrides; draft text is preserved.</p>';
    form.insertBefore(header, form.querySelector('.draft-ticket'));
    form.querySelectorAll('.draft-ticket').forEach((fieldset, i) => {
      mountRiskFirst(
        fieldset,
        state.data.runs.find(r => r.id === runId)?.result?.tickets[i],
        `draft-${i}`,
        `riskFirst-${i}`
      );
      const slot = document.createElement('div');
      slot.dataset.draftAssignments = String(i);
      fieldset.append(slot);
    });
    header.querySelector('button').addEventListener('click', () => load(form, runId));
    form.addEventListener('input', event => {
      if (event.target.closest('[data-draft-assignments]') || current?.form !== form) return;
      current.stale = true;
      form.querySelector('button[type="submit"]').disabled = true;
      form.querySelector('[data-draft-status]').textContent =
        'Draft scope changed. Refresh recommendations before importing; this resets assignment overrides.';
    });
    form.addEventListener('change', event => {
      if (!event.target.matches('[data-draft-provider], [data-draft-model]') || !current?.preview) return;
      const row = event.target.closest('[data-draft-phase]');
      const selection = {
        provider: row.querySelector('[data-draft-provider]').value,
        model: row.querySelector('[data-draft-model]').value,
        effort: row.querySelector('[data-draft-effort]').value
      };
      const focus = event.target.id;
      row.querySelector('[data-draft-fields]').innerHTML = fields(row, selection);
      document.getElementById(focus)?.focus();
    });
    load(form, runId);
  }
  function payload(form) {
    if (
      current?.form !== form ||
      current.stale ||
      current.loading ||
      !current.preview ||
      current.key !== JSON.stringify(drafts(form))
    )
      throw new Error('Refresh draft recommendations before importing.');
    const tickets = drafts(form).map((ticket, i) => ({
      ...ticket,
      assignments: [
        ...form.querySelector(`[data-draft-assignments="${i}"]`).querySelectorAll('[data-draft-phase]')
      ].map(row => ({
        provider: row.querySelector('[data-draft-provider]').value,
        model: row.querySelector('[data-draft-model]').value,
        effort: row.querySelector('[data-draft-effort]').value || 'medium'
      }))
    }));
    return { tickets, recommendationsFingerprint: current.preview.fingerprint };
  }
  return {
    mount,
    payload,
    ready: form => current?.form === form && !current.stale && !current.loading && Boolean(current.preview)
  };
}
