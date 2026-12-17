import test from 'node:test';
import assert from 'node:assert/strict';
import { nextPairNumber, checkPair, prepareComparison, comparisonView } from '../lib/build-comparison.mjs';
import { needsBuildPair } from '../public/blocker-guidance.js';
test('AU-53 comparison starts after verified numbers in this project and earlier pairs', () => {
  const runs = ['p', 'other'].map((projectId, i) => ({
    projectId,
    type: 'verification',
    report: { checks: [{ kind: 'native-smoke', passed: true, nativeBuild: String(i ? 300 : 22) }] }
  }));
  assert.equal(nextPairNumber(runs, [], 'p', '19'), 23);
  assert.equal(
    nextPairNumber(runs, [{ id: 'comparison:x', projectId: 'p', builds: [{ build: '24' }] }], 'p', '19'),
    25
  );
  assert.equal(nextPairNumber(runs, [], 'p', '32'), 33);
  assert.throws(() => nextPairNumber([], [], 'p', 'x'), /numeric/);
});
test('AU-53 no duplicate, skipped or unrelated app can masquerade as a signed pair', () => {
  const a = { build: '8', version: '1', cdhash: 'first', sha256: 'one', identifier: 'demo' };
  const b = { ...a, build: '9', cdhash: 'second', sha256: 'two' };
  checkPair([a, b], 8);
  for (const change of [
    { cdhash: a.cdhash },
    { sha256: a.sha256 },
    { identifier: 'other' },
    { build: '10' },
    { version: '2' }
  ])
    assert.throws(() => checkPair([a, { ...b, ...change }], 8), /distinct/);
});
test('AU-53 text cannot authorise signing and stale saved pairs are not offered', async () => {
  const ticket = {
    id: 'a',
    status: 'ready',
    acceptance: 'In live use, open both signed builds.',
    executionBlocker: { owner: 'peyton' }
  };
  assert.ok(needsBuildPair(ticket.acceptance));
  assert.equal(needsBuildPair('Check two signed builds in the simulator.'), false);
  const project = { id: 'p' };
  const app = { queue: { preferences: () => ({}) }, store: { get: () => ({}) } };
  await assert.rejects(prepareComparison(app, project, ticket), /approved signing/);
  assert.equal(comparisonView([{ id: 'comparison:a', binding: 'wrong' }], project, ticket), undefined);
});
