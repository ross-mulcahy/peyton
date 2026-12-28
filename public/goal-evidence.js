import { html } from './html.js';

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

function saveEvidence(productSignal, productOutcome) {
  const saves = productSignal?.metric === 'saveSuccess' && productSignal.current ? productSignal : null;
  if (!saves && !productOutcome) return;
  return html`<details>
    <summary>Save success · ${saves ? comparison(saves.signal, saves.changePp) : 'Last feature outcome'}</summary>
    ${
      saves &&
      html`<ul>${saveCounts('Current release', saves.current)}${saveCounts('Previous release', saves.previous)}</ul>
    ${saves.signal === 'insufficient' && html`<p class="hint">A comparison needs at least five save attempts on each release.</p>`}`
    }
    ${featureOutcome(productOutcome)}
    <p class="hint">Peyton counts successful saves, conflicts and full storage across the signed-in app. A rate change alone cannot show whether a particular feature caused it.</p>
  </details>`;
}

function featureOutcome(outcome) {
  if (!outcome) return;
  return html`<p>Latest feature measured · <strong>${outcome.title}</strong> · ${comparison(outcome.status, outcome.changePp)}</p>`;
}

const features = [
  ['create', 'Create'],
  ['edit', 'Edit'],
  ['search', 'Search'],
  ['filter', 'Filter'],
  ['refresh', 'Refresh'],
  ['inspect', 'Inspect']
];

function journeyTable({ current, previous }) {
  const samples = previous ? [current, previous] : [current];
  const row = (label, read) =>
    html`<tr><th scope="row">${label}</th>${samples.map(s => html`<td>${read(s) ?? '—'}</td>`)}</tr>`;
  return html`<table class="journey-table">
    <thead><tr><th scope="col">Signed-in activity</th><th scope="col">Current release</th>${previous && html`<th scope="col">Previous release</th>`}</tr></thead>
    <tbody>
      ${row('Completed edits', s => html`${s.succeeded} of ${s.attempts}`)}
      ${row('Discarded edits', s => s.cancelled)}
      ${row('Edits with validation errors or retries', s => s.friction)}
      ${row('Active days', s => s.days)}
    </tbody>
    <tbody>
      ${row('Page views with an interaction', s => s.views)}
      ${features.map(([key, name]) => row(name, s => s.features?.[key]))}
    </tbody>
    ${
      samples.some(s => s.funnel) &&
      html`<tbody>
      ${row('Search or filter sessions', s => s.funnel?.lookups)}
      ${row('Sessions with no results', s => s.funnel?.empty)}
      ${row('Returned to results', s => s.funnel?.recovered)}
      ${row('Completed edits after a search or filter', s => s.funnel && html`${s.funnel.completed} of ${s.funnel.edits}`)}
      ${row('Completed after validation errors', s => s.funnel && html`${s.funnel.corrected} of ${s.funnel.validation}`)}
      ${row('Completed after retrying', s => s.funnel && html`${s.funnel.retrySuccess} of ${s.funnel.retries}`)}
    </tbody>`
    }
  </table>`;
}

function workflowEvidence(journey, outcome) {
  const sample = journey?.metric === 'workflowCompletion' && journey.current ? journey : null;
  if (!sample && !outcome) return;
  return html`<details>
    <summary>Workflow completion · ${sample ? comparison(sample.signal, sample.changePp) : 'Last feature outcome'}</summary>
    ${outcome?.metric === 'lookupRecovery' && html`<p>Search recovery measures the share of search and filter sessions that avoid or recover from empty results. A comparison needs five sessions on each release.</p>`}
    ${featureOutcome(outcome)}
    ${sample && journeyTable(sample)}
    ${sample?.signal === 'insufficient' && html`<p class="hint">A comparison needs at least five editor exits on each release.</p>`}
    <p class="hint">An edit counts as complete when the editor closes after submission. Save success is measured separately. Each feature counts once per page view, even when used several times. Counts do not identify people or prove what caused a change.</p>
  </details>`;
}

const metrics = {
  lookupRecovery: 'Search recovery',
  workflowCompletion: 'Completed edits',
  saveSuccess: 'Save success'
};
const watchLabels = {
  baseline: 'Baseline established',
  stable: 'No sustained decline',
  watching: 'One weaker week',
  declined: 'Sustained decline',
  recovered: 'Recovered'
};

function weeklyEvidence(watch, date) {
  const rows = watch?.filter(row => Object.hasOwn(metrics, row.metric) && Object.hasOwn(watchLabels, row.status));
  if (!rows?.length) return;
  const decline = rows.some(row => row.status === 'declined');
  return html`<details>
    <summary>Weekly trends · ${decline ? 'Sustained decline' : 'Current release'}</summary>
    <ul>${rows.map(
      row => html`<li>
        <strong>${metrics[row.metric]}</strong> · ${watchLabels[row.status]}
        ${row.status !== 'baseline' && Number.isFinite(row.changePp) && html` · ${row.changePp > 0 && '+'}${row.changePp} percentage ${Math.abs(row.changePp) === 1 ? 'point' : 'points'}`}
        <p class="hint">Week ending ${date(row.at)} · ${row.attempts} attempts${row.status !== 'baseline' && html` · Baseline of ${row.baselineAttempts} ending ${date(row.baselineAt)}`}</p>
      </li>`
    )}</ul>
    <p class="hint">Peyton compares separate weeks on the same release. Each needs 20 attempts across at least two active days. Two consecutive weeks down at least 10 percentage points can bring planning forward.</p>
  </details>`;
}

function historyEvidence(history, policy, date) {
  const observations = (history ?? []).filter(row => Object.hasOwn(metrics, row.metric)).slice(-14);
  const plans = (policy ?? []).filter(
    row => Object.hasOwn(metrics, row.metric) && ['rethink', 'cooldown'].includes(row.action)
  );
  if (!plans.length && !observations.length) return;
  return html`${plans.map(row => html`<p><strong>${metrics[row.metric]}</strong> · ${row.action === 'cooldown' ? 'Targeted changes paused until' : 'Try a different approach if the issue persists before'} ${date(row.until)}</p>`)}
  ${
    observations.length > 0 &&
    html`<details>
    <summary>Feature outcomes · ${observations.length} ${observations.length === 1 ? 'observation' : 'observations'}</summary>
    <ul>${observations.toReversed().map(row => html`<li>${date(row.at)} · ${row.title} · ${metrics[row.metric]} · ${comparison(row.status, row.changePp)}${!row.initial && ' · Updated'}</li>`)}</ul>
    <p class="hint">Updated comparisons include earlier attempts on the same release. Counts overlap. A comparison can change as more attempts arrive.</p>
  </details>`
  }`;
}
function trialEvidence(trials, date) {
  const recent = trials?.filter(t => Object.hasOwn(metrics, t.metric)).slice(-12);
  if (!recent?.length) return;
  return html`<details>
    <summary>Last 90 days · ${recent.length} targeted ${recent.length === 1 ? 'release' : 'releases'}</summary>
    <ol>${recent.toReversed().map(
      t => html`<li>
      <strong>${t.title}</strong> · ${date(t.at)}<br>
      ${metrics[t.metric]} · ${comparison(t.status, t.changePp)}
      ${t.reversal && html`<strong> · Early result reversed</strong>`}
      ${t.attempts > 0 && html`<p class="hint">${t.attempts} observations against ${t.baselineAttempts} on the previous release · ${t.reliable ? 'Minimum sample reached' : 'Early evidence'}</p>`}
      ${Object.hasOwn(metrics, t.guardrail) && html`<p><strong>${metrics[t.guardrail]} declined</strong> during the same comparison.</p>`}
    </li>`
    )}</ol>
    <p class="hint">Each release appears once. Peyton looks for at least 20 observations and two active days on each side. Other changes can also affect the result.</p>
  </details>`;
}

export function productEvidence(
  {
    productSignal,
    productOutcome,
    journey,
    productHistory,
    productPolicy,
    productTrials,
    productWatch,
    measurementUntil
  },
  date = String
) {
  const workflow = ['workflowCompletion', 'lookupRecovery'].includes(productOutcome?.metric);
  const until = measurementUntil && date(measurementUntil);
  const target = productOutcome?.metric;
  const observing = until && Object.hasOwn(metrics, target);
  return html`${
    observing &&
    html`<p><strong>Measuring ${metrics[target].toLowerCase()} until ${until}</strong></p>
    <p class="hint">Early results can change. Peyton will wait before starting another automatic feature or refactor. Repairs and your requests can still go ahead.</p>`
  }${weeklyEvidence(productWatch, date)}${trialEvidence(productTrials, date)}${historyEvidence(productHistory, productPolicy, date)}${workflowEvidence(journey, workflow && productOutcome)}${saveEvidence(productSignal, !workflow && productOutcome)}`;
}

export function architectureEvidence(change) {
  if (!change) return;
  const { before, after, extracted } = change;
  if (![before, after, extracted].every(n => Number.isSafeInteger(n) && n > 0) || after >= before) return;
  return html`<details>
    <summary>Architecture · ${['sharedGuard', 'sharedHelper'].includes(change.kind) ? 'Two modules reduced' : 'Module reduced'} from ${before} to ${after} statements</summary>
    ${change.kind === 'sharedGuard' && html`<p>Two modules now share one input validation rule. The counts combine both original modules.</p>`}
    ${change.kind === 'sharedHelper' && html`<p>Two modules now share one helper function. The counts combine both original modules.</p>`}
    ${change.kind === 'sharedError' && html`<p>The controller and network client now use a shared error type.</p>`}
    ${change.kind === 'validation' && html`<p>Data validation now runs separately from network requests.</p>`}
    <p>The new module has ${extracted} statements and a separate test. Counts include declarations and executable statements.</p>
  </details>`;
}

export function distributedEvidence(receipts) {
  const imports = receipts?.filter(r => r.privateImport && r.tree === r.privateImport.hash);
  if (!imports?.length) return;
  const workers = new Set(imports.map(r => r.privateImport.worker)).size;
  const recovered = imports.filter(r => r.privateImport.recovered).length;
  return html`<details>
    <summary>Remote coding · ${imports.length} ${imports.length === 1 ? 'ticket' : 'tickets'} verified</summary>
    <p>Source from ${workers} private ${workers === 1 ? 'worker' : 'workers'} matched the locally tested and reviewed ticket snapshots.</p>
    ${recovered > 0 && html`<p>Peyton recovered ${recovered} ${recovered === 1 ? 'result' : 'results'} after a disconnect without repeating the coding work.</p>`}
  </details>`;
}
