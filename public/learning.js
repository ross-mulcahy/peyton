import { html } from './html.js';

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
