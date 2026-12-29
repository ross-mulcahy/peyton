import { canonicalProposal } from './goal-trials.mjs';
import { productSignal, targetFor } from './goal-renewal.mjs';
import { capabilities } from './providers.mjs';
import { roadmap } from '../public/roadmap.js';

const day = 86400000;
const week = 7 * day;
const key = projectId => 'private-saves:' + projectId;
const enrolled = row =>
  row.ownership?.renew === true &&
  !row.ownership.stoppedAt &&
  Number.isFinite(Date.parse(row.ownership.weeklySince)) &&
  row.grantId === null &&
  capabilities(row.provider).billing === 'subscription';

function buckets(store, row) {
  const item = store.db.prepare('SELECT data FROM local_settings WHERE id=?').get(key(row.projectId));
  if (!item) return [];
  const previous = JSON.parse(item.data);
  if (
    previous.objective !== row.id ||
    previous.workspace !== row.workspace ||
    previous.release !== row.release ||
    previous.since !== row.ownership.weeklySince
  )
    return [];
  return previous.days;
}

// Count only the final result of a real authenticated save. Never accept a
// page-supplied metric. Disposable browsers do not use this listener.
export function privateSaveObserver(store, projectId, site) {
  function current(release) {
    const pointer = site.pointer();
    if (pointer.active !== release || !pointer.tracking) return;
    const source = JSON.parse(pointer.tracking);
    if (!source?.id?.startsWith('project-objective:') || source.release !== release) return;
    const row = store.get('local_settings', source.id);
    if (
      !enrolled(row) ||
      row.projectId !== projectId ||
      row.release !== release ||
      row.status !== 'delivered' ||
      source.runId !== row.runId ||
      source.tree !== row.proof?.at(-1)?.tree
    )
      return;
    const saved = store.get('local_settings', 'project-site:' + projectId);
    if (
      saved.active !== release ||
      saved.status !== 'healthy' ||
      saved.stopped ||
      saved.rolledBack ||
      saved.objectiveId !== row.id ||
      saved.workspace !== row.workspace
    )
      return;
    const latest = store.db
      .prepare(
        "SELECT id FROM local_settings WHERE id GLOB 'project-objective:*' AND json_extract(data,'$.projectId')=? ORDER BY rowid DESC LIMIT 1"
      )
      .get(projectId);
    if (latest?.id !== row.id) return;
    return row;
  }
  return release => {
    try {
      const expected = current(release);
      if (!expected) return;
      return status => {
        if (![200, 409, 507].includes(status)) return;
        try {
          const row = current(release);
          if (row?.id !== expected.id || row.ownership.weeklySince !== expected.ownership.weeklySince) return;
          const today = Math.floor(Date.now() / day);
          const days = buckets(store, row).filter(d => d.day > today - 7 && d.day <= today);
          let bucket = days.find(d => d.day === today);
          if (!bucket) {
            bucket = { day: today, attempts: 0, succeeded: 0, conflicts: 0 };
            days.push(bucket);
          }
          if (bucket.attempts >= 4096) return;
          bucket.attempts++;
          bucket.succeeded += Number(status === 200);
          bucket.conflicts += Number(status === 409);
          store.put('local_settings', {
            id: key(projectId),
            objective: row.id,
            workspace: row.workspace,
            release,
            since: row.ownership.weeklySince,
            days
          });
        } catch {
          /* Observations must never change a save response. */
        }
      };
    } catch {
      return;
    }
  };
}

export function saveSample(store, row, time) {
  const today = Math.floor(time / day);
  const sum = { attempts: 0, succeeded: 0, conflicts: 0, days: 0 };
  const seen = new Set();
  for (const sample of buckets(store, row)) {
    const { day, attempts, succeeded, conflicts } = sample;
    if (day <= today - 7 || day > today) continue;
    if (
      ![day, attempts, succeeded, conflicts].every(n => Number.isSafeInteger(n) && n >= 0) ||
      attempts < 1 ||
      attempts > 4096 ||
      succeeded + conflicts > attempts ||
      seen.has(day)
    )
      return null;
    seen.add(day);
    sum.days++;
    sum.attempts += attempts;
    sum.succeeded += succeeded;
    sum.conflicts += conflicts;
  }
  return sum;
}

// Compare the latest seven UTC dates with the baseline frozen before
// implementation. Sparse or identical-release readings cannot establish a gain.
export function assessRoadmap(row, current, time) {
  const prior = row.ownership.trial;
  const previous = prior?.release && prior.release !== row.release ? prior.baseline : null;
  const saves = productSignal({ status: 'healthy', outcome: { metric: 'saveSuccess', current, previous } });
  const comparable = saves?.current.days >= 2 && saves?.previous?.days >= 2 && saves.signal !== 'insufficient';
  const outcome = comparable ? saves.signal : 'insufficient';
  // A second reading of the same delivery is not a second intervention.
  // Freeze the pause even if the general planner has nothing else to offer.
  const paused = row.roadmapReviews?.find(r => r.since === row.ownership.weeklySince && r.cooldownUntil);
  const misses = paused || !comparable || outcome === 'improved' ? 0 : (prior?.misses ?? 0) + 1;
  const until = paused?.cooldownUntil ?? row.ownership.cooldownUntil;
  const cooldownUntil = misses >= 2 ? new Date(time + 28 * day).toISOString() : Date.parse(until) > time ? until : null;
  const target = !cooldownUntil && saves?.current.days >= 2 && targetFor(saves, null, time) ? 'saveSuccess' : null;
  return {
    current: saves?.current ?? null,
    previous: saves?.previous ?? null,
    outcome,
    changePp: comparable ? saves.changePp : null,
    target,
    misses,
    ...(cooldownUntil ? { cooldownUntil } : {})
  };
}

function decisions(history) {
  const retired = [],
    delivered = [];
  const byId = new Map(history.map(h => [h.id, h]));
  for (const h of history) {
    for (const d of h.dismissedIdeas ?? []) {
      const idea = h.product?.ideas[d.index];
      if (idea) retired.push(idea);
    }
    const selected = h.ownership?.proposal ?? byId.get(h.feedbackFor)?.product?.ideas[h.ideaIndex];
    if (selected) retired.push(selected);
    if (h.verifiedAt && h.product)
      delivered.push({ title: h.product.outcome.task, acceptance: h.product.outcome.steps.at(-1).value });
  }
  return { retired, delivered };
}

export function discovery(project, history, site, assessment) {
  const row = history.at(-1);
  const { retired, delivered } = decisions(history);
  const { current, previous, outcome, changePp, target, cooldownUntil } = assessment;
  return {
    outline: {
      goal: project.brief.slice(0, 4000),
      delivered: delivered.slice(-16),
      existingControls: [],
      queued: [],
      retired: retired.slice(-30).map(i => i.change)
    },
    evidence: {
      target,
      saveSuccess: { current, previous, signal: outcome, changePp },
      productPolicy: cooldownUntil ? [{ metric: 'saveSuccess', action: 'cooldown' }] : [],
      accepted: !!row.acceptedAt,
      checks: { passed: site.outcomeWatch.passed, missed: site.outcomeWatch.missed, afterRepair: !!row.repairOf },
      suggestions: roadmap(row, history, site).map(({ change, benefit, measure }) => ({ change, benefit, measure }))
    }
  };
}

// Screen the whole decision history locally even when the planner only
// received a short recent excerpt. Neither a title nor a test can be reused.
export function chooseDiscovery(items, history) {
  const { retired, delivered } = decisions(history);
  const used = new Set(
    [...retired.flatMap(i => [i.change, i.measure]), ...delivered.flatMap(d => [d.title, d.acceptance])].map(
      canonicalProposal
    )
  );
  const next = items.find(i => !used.has(canonicalProposal(i.title)) && !used.has(canonicalProposal(i.acceptance)));
  if (next) return { change: next.title, benefit: next.reason, measure: next.acceptance };
}

export function weeklyPermission(row) {
  const { weeklySince, renew, cooldownUntil } = row.ownership;
  return { weeklySince, ...(renew ? { renew: true } : {}), ...(cooldownUntil ? { cooldownUntil } : {}) };
}

export function nextReviewAt(at, empty) {
  return new Date(Date.parse(at) + week * Math.min(4, 2 ** Math.max(0, empty - 1))).toISOString();
}
