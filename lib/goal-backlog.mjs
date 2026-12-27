import { goalStepLimit } from './browser-verification.mjs';
import { fail, id } from './store.mjs';
import { featureGoal, archiveFeature } from './goal-features.mjs';

// A follow-up cannot carry arbitrary diagnostics or worker prose into a
// new goal. The coordinator chooses from fixed categories and counts only
// completed attempts on the exact mission, ticket revision and queue job.
function friction(store, mission) {
  const counts = { browser: 0, tests: 0, review: 0 };
  if (!mission.delivery.receipts?.length) return counts;
  const receipts = new Map(mission.delivery.receipts.map(row => [row.ticketId, row]));
  const seen = new Set();
  for (const job of store.where('queue', 'projectId', mission.projectId)) {
    const receipt = receipts.get(job.ticketId);
    if (
      !receipt ||
      job.status !== 'completed' ||
      job.missionId !== mission.runId ||
      !job.runIds.includes(receipt.checksRunId) ||
      !job.runIds.includes(receipt.reviewRunId)
    )
      continue;
    for (const entry of job.goalReplans ?? []) {
      if (entry.revision !== receipt.revision || !job.runIds.includes(entry.runId) || seen.has(entry.runId)) continue;
      let run;
      try {
        run = store.get('runs', entry.runId);
      } catch {
        continue;
      }
      if (
        run?.id !== entry.runId ||
        run.queueId !== job.id ||
        run.projectId !== mission.projectId ||
        run.ticketId !== job.ticketId ||
        run.phaseId !== entry.phaseId ||
        run.missionId !== mission.runId ||
        run.revision !== receipt.revision
      )
        continue;
      seen.add(run.id);
      if (
        entry.trigger === 'review' &&
        run.type === 'review' &&
        run.status === 'succeeded' &&
        run.review?.verdict === 'changes_requested'
      )
        counts.review++;
      if (
        entry.trigger !== 'checks' ||
        run.type !== 'verification' ||
        run.status !== 'failed' ||
        !run.postBuild ||
        run.report?.passed !== false
      )
        continue;
      const check = run.report.checks?.find(c => c.passed === false);
      if (check?.kind === 'browser-ui' && check.checks?.some(step => step.passed === false)) counts.browser++;
      if (check?.kind === 'test' && !check.spawnFailure && Number.isInteger(check.exitCode) && check.exitCode > 0)
        counts.tests++;
    }
  }
  return counts;
}

// Retain no selectors, input values, field names or page content.
export function journeyMeasures(steps, viewports) {
  const overflow = Math.max(
    0,
    ...viewports.map(
      v =>
        new Set((v.layout ?? []).filter(s => Number.isSafeInteger(s.overflow) && s.overflow > 1).map(s => s.step)).size
    )
  );
  const reload = steps.findLastIndex(s => s.action === 'reload');
  const reloadVerified =
    reload >= 0 &&
    steps
      .slice(reload + 1)
      .some(
        s =>
          ['text', 'value', 'visible', 'enabled', 'disabled', 'focused'].includes(s.action) ||
          (s.action === 'count' && s.count > 0)
      );
  const measured = viewports.length === 2 && viewports.every(v => v.layout?.length);
  return {
    overflow,
    measured,
    reloadVerified,
    unverifiedReload: reload >= 0 && steps.length < goalStepLimit && !reloadVerified
  };
}

const priorities = [
  [
    'overflow',
    'Fix horizontal overflow',
    'Multiple browser steps exceeded the viewport.',
    'Find the overflowing states in the desktop and mobile journey. Keep controls reachable and labels readable. Remove page-level horizontal overflow without hiding content or disabling scrolling. Target at most one pixel of page overflow at every assertion.'
  ],
  [
    'reload',
    'Verify the result after reload',
    'The last reload has no subsequent outcome assertion.',
    'Extend the existing peyton.browser.json journey with a positive assertion after the final reload. Assert a meaningful user-visible result from the prior interaction. Keep all existing steps, remain within ' +
      goalStepLimit +
      ' steps and verify desktop and mobile.'
  ],
  [
    'browser',
    'Prevent recurring browser failures',
    'Browser interactions repeatedly failed before delivery.',
    'Trace the existing browser journey through event handling and state updates. Add a mounted offline regression test for the most fragile interaction and fix any defect it demonstrates.'
  ],
  [
    'tests',
    'Harden the tested workflow',
    'Offline tests repeatedly failed before delivery.',
    'Inspect boundary cases in the most important user workflow. Add an offline regression test for a previously untested invalid or interrupted operation and fix any defect it demonstrates.'
  ],
  [
    'review',
    'Verify edge cases independently',
    'Multiple independent reviews required corrections.',
    'Identify an observable edge case in the core workflow with no existing check. Add a focused offline test of the user-visible result and fix any defect it demonstrates.'
  ]
];
export function improvementGoal(item) {
  if (item.kind === 'brief') return item.goal;
  if (item.kind === 'feature') return featureGoal(item);
  return (
    priorities.find(([key]) => key === item.key)[3] +
    ' Make one focused improvement. Preserve features, existing tests, journey assertions, access controls and storage formats. No external actions or deployment changes.'
  );
}

export function planImprovements(store, mission, state, measures) {
  const count = friction(store, mission);
  const backlog = state.backlog.filter(b => b.kind === 'brief');
  for (const [key, title, reason] of priorities) {
    if (state.retired?.includes(key)) continue;
    const previous = state.backlog.find(b => b.key === key);
    // Remeasure layout and reload gaps. Keep confirmed repair history
    // across a managed successor even when its own build was uneventful.
    const evidence =
      key === 'overflow'
        ? measures?.overflow >= 2
        : key === 'reload'
          ? measures?.unverifiedReload
          : previous || count[key] >= 2;
    if (!evidence) continue;
    backlog.push({ id: previous?.id ?? id(), kind: 'quality', key, title, reason });
  }
  return state.roadmap ? backlog.concat(state.backlog.filter(b => b.kind === 'feature')) : backlog;
}

// Migrate the single pending brief in memory until the next write.
// Only an authorized successor or the original project may consume it.
export function backlogFor(s, projectId) {
  const items = s.backlog ?? (s.brief ? [{ id: 'legacy-' + s.generation, kind: 'brief', goal: s.brief }] : []);
  if (s.briefFor && s.briefFor !== projectId && s.followUpId !== projectId) return [];
  return items;
}

export function backlogView(items) {
  let index = 0;
  return items.map(({ kind, id, title, reason, queuedAt, acceptance, priority, target }) =>
    kind === 'brief'
      ? { id, kind, queuedAt, title: 'Requested improvement ' + ++index, reason: 'Queued by the owner.' }
      : {
          id,
          kind,
          title,
          reason,
          ...(kind === 'feature'
            ? {
                acceptance,
                priority,
                queuedAt,
                ...(['saveSuccess', 'workflowCompletion', 'lookupRecovery'].includes(target) ? { target } : {})
              }
            : {})
        }
  );
}

export function editBacklog(state, { brief, append, dismiss, queuedAt }) {
  let { backlog, retired = [] } = state;
  if (brief) {
    const briefs = backlog.filter(b => b.kind === 'brief');
    const normalize = s => s.trim().replace(/\s+/gu, ' ').toLowerCase();
    if (
      briefs.length >= 5 ||
      (briefs.length && append !== true) ||
      briefs.some(b => normalize(b.goal) === normalize(brief))
    )
      throw fail('An improvement is already queued or the queue is full.', 409);
    backlog = [
      ...briefs,
      { id: id(), kind: 'brief', queuedAt, goal: brief.trim() },
      ...backlog.filter(b => b.kind !== 'brief')
    ];
  }
  if (dismiss !== undefined) {
    const item = backlog.find(b => b.id === dismiss);
    if (!item) throw fail('This item is no longer queued.', 409);
    if (item.key) retired = [...retired, item.key];
    backlog = backlog.filter(b => b !== item);
    if (item.kind === 'feature')
      return {
        backlog,
        retired,
        roadmapArchive: archiveFeature(state.roadmapArchive, item.title, 'dismissed', queuedAt)
      };
  }
  return { backlog, retired };
}
