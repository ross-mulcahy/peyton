import { runUsage } from './ai-usage.mjs';

const DAY = 86400000;
const time = value => (Number.isFinite(Date.parse(value)) ? Date.parse(value) : null);
const ratio = (a, b) => (b ? a / b : null);
const median = values => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b),
    n = sorted.length;
  return n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
};

// Metadata only: no briefs, feedback, commands, file paths or account contents.
export function outcomeUnits({ tickets, runs, projects, at, cutoff = at, usageFor = runUsage }) {
  const aliveAtCutoff = row => !row.deletedAt || time(row.deletedAt) >= cutoff;
  const projectIds = new Set(projects.filter(aliveAtCutoff).map(p => p.id));
  const units = [];
  const byTicket = new Map();
  for (const run of runs) {
    const started = time(run.startedAt);
    if (!run.ticketId || run.imported || !aliveAtCutoff(run) || started === null || started > at) continue;
    if (!byTicket.has(run.ticketId)) byTicket.set(run.ticketId, []);
    byTicket.get(run.ticketId).push(run);
  }
  for (const ticket of tickets.filter(t => projectIds.has(t.projectId) && aliveAtCutoff(t))) {
    const rr = byTicket.get(ticket.id) ?? [];
    const editable = rr.filter(r => r.type === 'execute' && r.allowEdits && Number.isInteger(r.revision));
    for (const revision of new Set(editable.map(r => r.revision))) {
      const current = rr.filter(r => r.revision === revision).sort((a, b) => time(a.startedAt) - time(b.startedAt));
      const first = Math.min(...editable.filter(r => r.revision === revision).map(r => time(r.startedAt)));
      const decisions = (ticket.reviews ?? [])
        .filter(
          r =>
            r.revision === revision &&
            ['accept', 'request_changes'].includes(r.decision) &&
            time(r.at) !== null &&
            time(r.at) >= first &&
            time(r.at) <= at
        )
        .sort((a, b) => time(a.at) - time(b.at));
      const accept = decisions.find(r => r.decision === 'accept');
      const ai = current.filter(r => r.provider && !['local', 'manual'].includes(r.provider));
      const toAcceptance = accept ? ai.filter(r => time(r.endedAt) !== null && time(r.endedAt) <= time(accept.at)) : [];
      const usages = toAcceptance.map(usageFor);
      const completeUsage =
        toAcceptance.length > 0 &&
        usages.every(u => u && Number.isFinite(u.inputTokens) && Number.isFinite(u.outputTokens));
      const lastActivity = Math.max(first, ...current.map(r => time(r.startedAt)), ...decisions.map(r => time(r.at)));
      units.push({
        ticketId: ticket.id,
        revision,
        projectId: ticket.projectId,
        workspace: ticket.workspace,
        firstEditableAt: first,
        lastActivityAt: lastActivity,
        firstDecision: decisions[0]?.decision ?? null,
        unreviewed: decisions.length ? null : revision < ticket.revision ? 'superseded' : 'pending',
        ownerChangeRequests: decisions.filter(r => r.decision === 'request_changes').length,
        accepted: !!accept,
        acceptedThenReopened:
          !!accept && decisions.some(r => r.decision === 'request_changes' && time(r.at) > time(accept.at)),
        acceptedAiMinutes: accept
          ? toAcceptance.reduce((n, r) => n + Math.max(0, time(r.endedAt) - time(r.startedAt)) / 60000, 0)
          : null,
        acceptedTokens: completeUsage ? usages.reduce((n, u) => n + u.inputTokens + u.outputTokens, 0) : null,
        acceptedElapsedHours: accept ? (time(accept.at) - first) / 3600000 : null,
        aiRuns: ai.length,
        ownerReworkAiRuns: ai.filter(r =>
          decisions.some(d => d.decision === 'request_changes' && time(d.at) < time(r.startedAt))
        ).length,
        modelMix: [
          ...new Set(ai.map(r => JSON.stringify([r.provider, r.model || 'unknown/default', r.effort || 'unknown'])))
        ].map(key => {
          const [provider, model, effort] = JSON.parse(key);
          return {
            provider,
            model,
            effort,
            runs: ai.filter(
              r =>
                r.provider === provider &&
                (r.model || 'unknown/default') === model &&
                (r.effort || 'unknown') === effort
            ).length
          };
        })
      });
    }
  }
  return units;
}

export function outcomeSummary(units) {
  const reviewed = units.filter(u => u.firstDecision),
    accepted = units.filter(u => u.accepted);
  const first = reviewed.filter(u => u.firstDecision === 'accept').length;
  return {
    started: units.length,
    reviewed: reviewed.length,
    acceptedFirst: first,
    firstReviewRate: ratio(first, reviewed.length),
    pending: units.filter(u => u.unreviewed === 'pending').length,
    superseded: units.filter(u => u.unreviewed === 'superseded').length,
    accepted: accepted.length,
    reopened: accepted.filter(u => u.acceptedThenReopened).length,
    ownerChangeRequests: units.reduce((n, u) => n + u.ownerChangeRequests, 0),
    ownerReworkAiRuns: units.reduce((n, u) => n + u.ownerReworkAiRuns, 0),
    aiRuns: units.reduce((n, u) => n + u.aiRuns, 0),
    medianAiMinutes: median(accepted.map(u => u.acceptedAiMinutes)),
    medianElapsedHours: median(accepted.map(u => u.acceptedElapsedHours)),
    medianTokens: median(accepted.map(u => u.acceptedTokens).filter(n => n !== null)),
    acceptedWithTokenCoverage: accepted.filter(u => u.acceptedTokens !== null).length
  };
}

const modelMix = units => {
  const rows = new Map();
  for (const unit of units)
    for (const model of unit.modelMix) {
      const key = JSON.stringify([unit.projectId, model.provider, model.model, model.effort]);
      const row = rows.get(key) ?? { projectId: unit.projectId, ...model, runs: 0 };
      row.runs += model.runs;
      rows.set(key, row);
    }
  return [...rows.values()];
};

/** @param {{store: any, buildInfo: any, notify: Function, clock?: () => number}} options */
export function createOutcomeTracking({ store, buildInfo, notify, clock = Date.now }) {
  const key = `outcomes:release:${buildInfo.version}:${buildInfo.build}`;
  // The board already reads activity for display. Outcome accounting only
  // needs it for accepted runs whose saved counters are missing or partial.
  const usageFor = run => {
    if (Number.isFinite(run.usage?.inputTokens) && Number.isFinite(run.usage?.outputTokens)) return run.usage;
    return runUsage(store.runEvents ? { ...run, events: store.runEvents(run.id) } : run);
  };
  let baseline;
  try {
    baseline = store.get('local_settings', key);
  } catch {
    /* First launch of this release. */
  }
  if (!baseline) {
    const cutoff = clock(),
      projects = store.all('projects', { includeDeleted: true });
    const units = outcomeUnits({
      tickets: store.all('tickets', { includeDeleted: true }),
      runs: store.all('runs', { includeDeleted: true, eventLimit: 0 }),
      usageFor,
      projects,
      at: cutoff
    });
    baseline = store.put('local_settings', {
      id: key,
      version: 1,
      release: { version: buildInfo.version, build: buildInfo.build },
      cutoff,
      projects: projects.filter(p => !p.deletedAt).map(p => ({ id: p.id, name: p.name, workspace: p.workspace })),
      units: units.filter(u => u.firstEditableAt >= cutoff - 30 * DAY && u.firstEditableAt < cutoff),
      notifiedSpaces: []
    });
  }
  let cached = null,
    version = -1;
  const currentVersion = () => store.outcomeVersion?.() ?? store.version();
  function sync() {
    if (cached && currentVersion() === version) return;
    const at = clock(),
      projects = store.all('projects', { includeDeleted: true });
    const all = outcomeUnits({
      tickets: store.all('tickets', { includeDeleted: true }),
      runs: store.all('runs', { includeDeleted: true, eventLimit: 0 }),
      usageFor,
      projects,
      at,
      cutoff: baseline.cutoff
    });
    cached = {
      at,
      all,
      projects: [
        ...new Map(
          [...baseline.projects, ...projects].map(p => [p.id, { id: p.id, name: p.name, workspace: p.workspace }])
        ).values()
      ]
    };
    for (const workspace of ['work', 'personal']) {
      const after = all.filter(u => u.workspace === workspace && u.firstEditableAt >= baseline.cutoff);
      const summary = outcomeSummary(after);
      if (summary.reviewed >= 20 && !baseline.notifiedSpaces.includes(workspace)) {
        baseline = store.put('local_settings', {
          ...baseline,
          notifiedSpaces: [...baseline.notifiedSpaces, workspace]
        });
        notify({
          key: `${key}:${workspace}:checkpoint`,
          workspace,
          kind: 'complete',
          title: 'Real-project comparison is ready',
          message: `${summary.reviewed} new ticket revisions have an owner review. Open Spending controls to compare acceptance, reopenings, rework and runtime with the frozen baseline. Different projects and models can affect the result.`
        });
      }
    }
    version = currentVersion();
  }
  function read(workspace, projectId = null) {
    sync();
    const selected = rows => rows.filter(u => u.workspace === workspace && (!projectId || u.projectId === projectId));
    const before = selected(baseline.units),
      after = selected(cached.all).filter(u => u.firstEditableAt >= baseline.cutoff);
    const carryover = selected(cached.all).filter(
      u => u.firstEditableAt < baseline.cutoff && u.lastActivityAt >= baseline.cutoff
    );
    const current = outcomeSummary(after);
    return {
      release: baseline.release,
      cutoff: new Date(baseline.cutoff).toISOString(),
      generatedAt: new Date(cached.at).toISOString(),
      before: outcomeSummary(before),
      after: current,
      carryover: outcomeSummary(carryover),
      checkpoint: { target: 20, reviewed: current.reviewed, reached: current.reviewed >= 20 },
      projects: cached.projects
        .filter(p => p.workspace === workspace && (!projectId || p.id === projectId))
        .map(p => ({
          ...p,
          before: outcomeSummary(before.filter(u => u.projectId === p.id)),
          after: outcomeSummary(after.filter(u => u.projectId === p.id))
        })),
      modelMix: {
        before: modelMix(before),
        after: modelMix(after)
      },
      limitations: [
        'Automatic, local measurement from saved history; no model calls or real account actions. Baseline is frozen at first launch of this release and survives unchanged restarts.',
        'First-review acceptance includes rejected revisions, not just eventually accepted work. Unreviewed and superseded revisions stay visible. Pre-existing work is reported separately.',
        'This is an observational comparison across recorded projects, including test projects. Work difficulty, models, effort and owner review habits can change; 20 reviews is a checkpoint, not proof of improvement.',
        'Runtime sums AI run durations; elapsed hours include owner waits. Token medians use only accepted revisions with complete reported usage, including cached/repeated input. Reopenings can lag acceptance.',
        'A request for changes is not automatically a defect or false completion. Revisions on one ticket are correlated. No prompt, routing, permission or acceptance changes are made from these numbers.'
      ]
    };
  }
  sync();
  return { sync, read };
}
