import { html } from './html.js';
import { outcomeComparisonMarkup } from './outcome-comparison.js';

const pct = value => (value === null || value === undefined ? '–' : `${Math.round(value * 100)}%`);
const num = value => (value === null || value === undefined ? '–' : Number(value).toLocaleString());
const signalLabel = {
  owner_rejected_verified: 'You sent back verified work',
  owner_changes: 'You asked for changes',
  reviewer_blocker: 'Reviewer blocker',
  claim_check: 'Claim check failed',
  checks_failed: 'Peyton’s checks failed'
};

// "Is Peyton getting better?" Report-only view of lib/learning-ledger.mjs.
export function learningMarkup(ledger) {
  if (!ledger) return html`<p class="hint">Learning trends will appear after the workspace loads.</p>`;
  const t = ledger.totals;
  return html`<section aria-labelledby="learning-heading">
    <h2 id="learning-heading">Is Peyton getting better?</h2>
    ${outcomeComparisonMarkup(ledger.releaseComparison)}
    ${
      (ledger.proposals ?? []).length > 0 &&
      html`<details>
      <summary>Proposed regression checks (${ledger.proposals.length})</summary>
      <p>These patterns occurred on separate tickets. Review the evidence and proposed criteria. Creating a draft starts no work and changes no prompt, model or permission.</p>
      ${ledger.proposals.map(p => html`<article class="panel"><h3>${p.title}</h3><p>${p.incidentCount ?? p.sources.length} recorded incidents · ${p.kind === 'evaluation' ? 'Synthetic model evaluation' : 'Application regression test'}</p><ul>${p.sources.map(s => html`<li><button type="button" class="text-button" data-action="ticket" data-id="${s.ticketId}"> ${s.title || 'Source ticket'}</button> · revision ${s.revision}${s.runId && html` · <button type="button" class="text-button" data-action="run" data-id="${s.runId}">Run evidence</button>`}${s.path ? ` · ${s.path}` : ''}${s.detail && html`<p>${s.detail}</p>`}</li>`)}</ul><details><summary>Review the proposed draft</summary><p class="prewrap">${p.requirements}</p><p class="prewrap">${p.acceptance}</p></details><div class="actions"><button type="button" class="button" data-action="learning-draft" data-id="${p.id}">Create draft for review</button><button type="button" class="text-button" data-action="learning-dismiss" data-id="${p.id}">Dismiss</button></div></article>`)}
    </details>`
    }
    ${(ledger.guards ?? []).length > 0 && html`<details><summary>Regression proposal history (${ledger.guards.length})</summary><ul>${ledger.guards.map(p => html`<li>${p.message} · ${p.status === 'built' ? 'Accepted regression work; coverage is defined by its evidence' : p.status}${p.ticketId && html` · <button type="button" class="text-button" data-action="ticket" data-id="${p.ticketId}">Open regression ticket</button>`}</li>`)}</ul></details>`}
    ${ledger.toolEfficiency?.runs > 0 && html`<details><summary>Tool and context efficiency</summary><p>${num(ledger.toolEfficiency.completed)} completed tools across ${num(ledger.toolEfficiency.runs)} measured runs. ${num(ledger.toolEfficiency.outputBytes)} output bytes across ${num(ledger.toolEfficiency.measuredOutputs)} measured outputs; ${num(ledger.toolEfficiency.largeOutputs)} exceeded 32 KB.</p><p>Frequently read files may benefit from a focused reference or smaller modules. During local implementation Peyton can redirect repeated exploration before the first edit.</p><ul>${ledger.toolEfficiency.reads.map(r => html`<li>${r.path}: ${num(r.whole)} whole reads, ${num(r.excerpt)} excerpts across ${num(r.runs)} runs${r.requested ? html` · ${num(r.overlap)} of ${num(r.requested)} requested lines repeated` : ''}</li>`)}</ul><p class="hint">${ledger.toolEfficiency.limitations}</p></details>`}
    ${
      t.acceptedTickets
        ? html`<p>${num(t.acceptedTickets)} accepted tickets · ${pct(t.firstTimeRate)} accepted first time · ${pct(t.fixLoopRate)} needed the fix loop · ${num(t.verifiedRejections)} verified tickets you sent back</p>
            <p>${num(t.tokensPerAccepted)} tokens per accepted ticket, ${pct(t.reworkShare)} of them rework${t.apiUsdPerAccepted ? ` · $${t.apiUsdPerAccepted.toFixed(4)} API per accepted ticket` : ''}. Builds passing Peyton’s gates first time: ${pct(t.buildFirstPassRate)}. Cache hit rate: workers ${pct(t.workerCacheRate)}, reviewer ${pct(t.reviewerCacheRate)}.</p>`
        : html`<p>No accepted tickets yet. Trends start after your first acceptance.</p>`
    }
    ${
      ledger.tokenEstimate.samples >= 3 &&
      html`<p>Similar accepted tickets used ${num(ledger.tokenEstimate.median)} tokens (median), ${num(ledger.tokenEstimate.p90)} at the 90th percentile, across ${num(ledger.tokenEstimate.samples)} tickets.</p>`
    }
    ${
      ledger.trend.length > 0 &&
      html`<div class="usage-table" role="region" aria-label="Weekly learning trend" tabindex="0">
        <table>
          <caption>Weekly trend</caption>
          <thead><tr><th scope="col">Week of</th><th scope="col">Accepted</th><th scope="col">First time</th><th scope="col">Fix loop</th><th scope="col">Tokens per ticket</th><th scope="col">Rework</th><th scope="col">Cache · workers / reviewer</th></tr></thead>
          <tbody>${ledger.trend.map(
            w =>
              html`<tr><th scope="row">${w.week}</th><td>${num(w.accepted)}</td><td>${pct(w.firstTimeRate)}</td><td>${pct(w.fixLoopRate)}</td><td>${num(w.tokensPerAccepted)}</td><td>${pct(w.reworkShare)}</td><td>${pct(w.workerCacheRate)} / ${pct(w.reviewerCacheRate)}</td></tr>`
          )}</tbody>
        </table>
      </div>`
    }
    ${
      ledger.modelOutcomes.length > 0 &&
      html`<div class="usage-table" role="region" aria-label="Build results by model" tabindex="0">
        <table>
          <caption>Build attempts by phase, model and effort</caption>
          <thead><tr><th scope="col">Phase · model · effort</th><th scope="col">Attempts</th><th scope="col">Passed first time</th><th scope="col">Tokens per attempt</th><th scope="col">Accepted tickets</th></tr></thead>
          <tbody>${ledger.modelOutcomes.map(
            m =>
              html`<tr><th scope="row">${m.phase || 'unnamed'}<br>${m.provider} · ${m.model} · ${m.effort}</th><td>${num(m.attempts)}</td><td>${pct(m.firstPassRate)}</td><td>${num(m.tokensPerAttempt)}</td><td>${num(m.acceptedTickets)} of ${num(m.tickets)}</td></tr>`
          )}</tbody>
        </table>
      </div>`
    }
    ${
      ledger.signals.length > 0 &&
      html`<details>
        <summary>Recent lessons to learn (${ledger.signals.length})</summary>
        <ul>${ledger.signals.map(
          s =>
            html`<li><strong>${signalLabel[s.kind] ?? s.kind}</strong>${s.title ? html` · ${s.title}` : ''}: ${s.text}</li>`
        )}</ul>
      </details>`
    }
    <details>
      <summary>How to read these numbers</summary>
      <ul>${ledger.limitations.map(item => html`<li>${item}</li>`)}</ul>
    </details>
  </section>`;
}

export function createLearningUI({ state, api, refresh, notify }) {
  async function handleAction(action, key) {
    if (!['learning-draft', 'learning-dismiss'].includes(action)) return false;
    const proposal = state.data.learning?.[state.workspace]?.proposals.find(p => p.id === key);
    if (!proposal) throw new Error('Refresh to review the current learning evidence.');
    await api(`/api/projects/${proposal.projectId}/learning/${key}`, {
      action: action === 'learning-draft' ? 'draft' : 'dismiss',
      fingerprint: proposal.fingerprint
    });
    await refresh();
    notify(
      action === 'learning-draft'
        ? 'Regression draft created in Inbox. Review its scope before starting it.'
        : 'Proposal dismissed.'
    );
    return true;
  }
  return { handleAction };
}
