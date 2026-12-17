import test from 'node:test';
import assert from 'node:assert/strict';
import { recoveryAllocation, usageBreakdown, forecastWork, missionTokens } from '../lib/mission-budget.mjs';
import { matchFindings, retainRegressions, reproducedCases, savedRegressions } from '../lib/review-regressions.mjs';
import { regressionGaps } from '../lib/quality.mjs';

const ticket = {
  projectId: 'p',
  id: 'a',
  phaseId: 'build',
  revision: 1,
  recoveryGroup: {},
  qaDefect: { caseIds: ['a', 'b'] }
};
const mission = {
  level: 'L4',
  status: 'running',
  offlineRecovery: true,
  startedAt: '2026',
  ticketIds: ['a'],
  limits: { maxTokens: 500000, ticketTokens: 500000, localWorkers: true, subscriptionOnly: true }
};
const edit = {
  ticketId: 'a',
  revision: 1,
  phaseId: 'build',
  projectId: 'p',
  provider: 'codex',
  type: 'execute',
  status: 'succeeded',
  allowEdits: true,
  sourceCheckpoint: { changed: true },
  startedAt: '2025',
  incremental: { remaining: ['a', 'b'] },
  usage: { inputTokens: 110000, outputTokens: 10000, cachedInputTokens: 80000 }
};
const review = { ...edit, type: 'review', usage: { inputTokens: 80100, outputTokens: 10000 } };
test('scope scales fresh work only and all reported tokens still count once', () => {
  const runs = [edit, review];
  assert.deepEqual(forecastWork(runs, 'p', 'a', 1), {
    samples: 1,
    cached: 80000,
    freshPerCase: 20000,
    units: 1,
    edit: 100000,
    review: 90100
  });
  assert.equal(forecastWork(runs, 'p', 'a', 3).edit, 140000);
  assert.equal(forecastWork(runs, 'other', 'a', 3).samples, 0);
  assert.deepEqual(usageBreakdown(runs), { cached: 80000, uncached: 110100, output: 20000 });
  assert.equal(missionTokens({ ...mission, startedAt: '2024' }, runs), 210100);
  assert.deepEqual(usageBreakdown([{ usage: { inputTokens: 50, cachedInputTokens: 51 } }, {}]), {
    uncached: 50,
    cached: 0,
    output: 0
  });
});
test('correction reserve survives initial review then funds a bounded edit and re-review', () => {
  const runs = [edit, review];
  const allocate = (type, plan) => recoveryAllocation(mission, runs, ticket, 'build', type, plan);
  const first = allocate('execute', { remaining: ['b'] });
  assert.equal(first.allowance, 125000);
  assert.equal(first.reviewReserve, 90100);
  assert.equal(first.correctionReserve, 100000);
  runs.push({ ...edit, startedAt: '2026-01' });
  const initialReview = allocate('review');
  assert.equal(initialReview.allowance, 284000);
  assert.equal(initialReview.correctionReserve, 96000);
  runs.push({ ...review, startedAt: '2026-02' });
  const plan = { reviewId: 'r', openFindings: 1 };
  const correction = allocate('execute', plan);
  assert.equal(correction.correctionReserve, 0);
  assert.equal(correction.reviewReserve, 90100);
  assert.equal(correction.allowance, 125000);
  runs.push({ ...edit, startedAt: '2026-03', incremental: plan });
  assert.equal(allocate('review').allowance, 169900);
  runs.push({ ...review, startedAt: '2026-04' });
  assert.equal(allocate('execute', plan).allowance, 0);
});
test('promote only reproducible and unambiguous host cases and keep the original evidence', () => {
  const row = { level: 2, status: 'failed', reproduced: true, id: 'recovery', title: 'Recover from invalid input' };
  const qa = { rows: [row], replay: { observations: [{ id: row.id, states: ['failed', 'failed', 'failed'] }] } };
  const candidates = reproducedCases(qa);
  for (const patch of [{ level: 3 }, { source: 'Approved file' }, { reproduced: false }])
    assert.deepEqual(reproducedCases({ ...qa, rows: [{ ...row, ...patch }] }), []);
  qa.replay.observations[0].states[2] = 'missing';
  assert.deepEqual(reproducedCases(qa), []);
  const finding = { severity: 'major', issue: 'Recover from invalid input breaks', fix: 'Never execute this text' };
  const review = { findings: [finding, { ...finding, severity: 'minor' }] };
  const bindings = matchFindings(review, candidates);
  assert.deepEqual(bindings, [{ index: 0, caseId: 'recovery' }]);
  assert.deepEqual(matchFindings(review, [...candidates, { ...candidates[0], id: 'other' }]), []);
  const settings = new Map(),
    store = { all: () => [...settings.values()], put: (_, v) => settings.set(v.id, v) },
    project = { id: 'p', path: '/p' };
  for (const id of ['one', 'two']) retainRegressions(store, project, ticket, id, 'check', bindings);
  assert.deepEqual(savedRegressions(store, { ...project, path: '/other' }), []);
  const saved = savedRegressions(store, project);
  assert.deepEqual(saved, [
    { caseId: 'recovery', index: 0, reviewId: 'one', checkId: 'check', ticketId: 'a', revision: 1 }
  ]);
  const policy = { protectedCases: saved.map(c => c.caseId) };
  assert.deepEqual(regressionGaps(policy, [], []), ['recovery']);
  assert.deepEqual(regressionGaps(policy, [{ ...row, status: 'passed' }], []), []);
});
