import { html } from './html.js';

export function portfolioSummary(portfolio) {
  if (!portfolio?.projects) return;
  const { projects, workers, remaining, limit, incidentRemaining, incidentLimit, plannerRemaining, plannerLimit } =
    portfolio;
  return html`<section class="goal-portfolio" aria-label="Maintenance portfolio">
    <h3>Maintenance portfolio · ${projects} ${projects === 1 ? 'project' : 'projects'}</h3>
    <dl>
      ${portfolio.buildSlots && html`<div><dt>Active builds</dt><dd>${portfolio.activeBuilds} of ${portfolio.buildSlots}</dd></div>`}
      ${
        portfolio.fleet &&
        html`<div><dt>Local capacity</dt><dd>${portfolio.fleet.local}</dd></div>
      <div><dt>Remote coding</dt><dd>${portfolio.fleet.offloaded} of ${portfolio.fleet.configured}</dd></div>
      <div><dt>Workers in backoff</dt><dd>${portfolio.fleet.cooling}</dd></div>`
      }
      <div><dt>Worker limit</dt><dd>${workers}</dd></div>
      <div><dt>Builds left</dt><dd>${remaining} of ${limit}</dd></div>
      <div><dt>Repairs left</dt><dd>${incidentRemaining} of ${incidentLimit}</dd></div>
      <div><dt>Planning turns left</dt><dd>${plannerRemaining} of ${plannerLimit}</dd></div>
    </dl>
    ${portfolio.fleet && html`<p class="hint">The limit includes configured private workers outside backoff. Each remote coding turn frees a local slot once the job is sent. Reviews and checks stay local.</p>`}
    <p class="hint">Projects share ticket workers. Each automatic maintenance build, repair or planning turn counts toward both project and portfolio limits for 24 hours.</p>
  </section>`;
}

export function projectAllocation({ enabled, allocation }) {
  if (!enabled || !allocation || allocation.status === 'paused') return;
  const { status, workers, maxTokens } = allocation;
  if (status === 'waiting') return html`<p>Waiting for the next build allowance. Monitoring continues.</p>`;
  if (!['active', 'eligible'].includes(status) || !workers || !maxTokens) return;
  return html`<p>${status === 'active' ? 'Current build' : 'Build allowance'} · Up to ${workers} ticket ${workers === 1 ? 'worker' : 'workers'} · ${maxTokens.toLocaleString()} tokens</p>`;
}
