import { html } from './html.js';

const pct = n => (n === null ? '—' : `${Math.round(n * 100)}%`);
const number = n => (n === null ? '—' : Number(n).toLocaleString(undefined, { maximumFractionDigits: 1 }));
const accepted = s => `${pct(s.firstReviewRate)} (${s.acceptedFirst}/${s.reviewed})`;
export function outcomeComparisonMarkup(comparison) {
  if (!comparison) return '';
  const { before, after, release, checkpoint } = comparison;
  const models = new Map();
  for (const side of ['before', 'after'])
    for (const model of comparison.modelMix[side]) {
      const key = JSON.stringify([model.projectId, model.provider, model.model, model.effort]);
      const row = models.get(key) ?? { ...model, before: 0, after: 0 };
      row[side] += model.runs;
      models.set(key, row);
    }
  const rows = [
    ['Accepted on first review', accepted(before), accepted(after)],
    ['Started revisions', number(before.started), number(after.started)],
    [
      'Unreviewed · pending / superseded',
      `${before.pending} / ${before.superseded}`,
      `${after.pending} / ${after.superseded}`
    ],
    ['Accepted, then reopened', `${before.reopened}/${before.accepted}`, `${after.reopened}/${after.accepted}`],
    ['Owner change requests', number(before.ownerChangeRequests), number(after.ownerChangeRequests)],
    [
      'AI runs after owner change requests',
      `${before.ownerReworkAiRuns}/${before.aiRuns}`,
      `${after.ownerReworkAiRuns}/${after.aiRuns}`
    ],
    ['Median AI runtime to first acceptance · min', number(before.medianAiMinutes), number(after.medianAiMinutes)],
    [
      'Median elapsed time to first acceptance · hours',
      number(before.medianElapsedHours),
      number(after.medianElapsedHours)
    ],
    ['Median reported tokens · complete records only', number(before.medianTokens), number(after.medianTokens)],
    [
      'Accepted revisions with full token coverage',
      `${before.acceptedWithTokenCoverage}/${before.accepted}`,
      `${after.acceptedWithTokenCoverage}/${after.accepted}`
    ]
  ];
  return html`<section class="panel"><h3>Real-project outcomes · automatic tracking</h3><p>Comparing new work since v${release.version} · Build ${release.build}, installed ${new Date(comparison.cutoff).toLocaleString()}. The baseline is the preceding 30 days of saved work.</p><p>${after.reviewed ? 'These are observed outcomes; different work and models can affect the result.' : 'No new owner-reviewed revisions yet. Improvement on real projects is not established.'} ${checkpoint.reviewed} of ${checkpoint.target} reviews toward the next comparison checkpoint. ${comparison.carryover.started} pre-existing revisions have new activity and are kept separate.</p><div class="usage-table" role="region" aria-label="Real-project outcome comparison" tabindex="0"><table><caption>Before and after this release</caption><thead><tr><th scope="col">Measure</th><th scope="col">Before</th><th scope="col">New work</th></tr></thead><tbody>${rows.map(([label, a, b]) => html`<tr><th scope="row">${label}</th><td>${a}</td><td>${b}</td></tr>`)}</tbody></table></div><details><summary>Projects, models and measurement limits</summary><ul>${comparison.projects.map(p => html`<li>${p.name}: before ${accepted(p.before)} · new work ${accepted(p.after)}</li>`)}</ul><h4>Models and effort</h4><ul>${[...models.values()].map(m => html`<li>${comparison.projects.find(p => p.id === m.projectId)?.name ?? 'Earlier project'} · ${m.provider} · ${m.model} · ${m.effort}: before ${m.before} AI runs; new work ${m.after}</li>`)}</ul><p>Compare similar projects and work before attributing a change to this release.</p><ul>${comparison.limitations.map(item => html`<li>${item}</li>`)}</ul></details><p class="hint">Updates automatically while Peyton is open. No scripts, model calls or approvals are needed. Peyton posts one update when the Space reaches 20 new reviewed revisions.</p></section>`;
}
