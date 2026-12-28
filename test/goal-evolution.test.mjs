import test from 'node:test';
import assert from 'node:assert/strict';
import { extractionBaseline, eligibleExtraction, portableBaseline } from '../lib/goal-evolution.mjs';

test('one cooldown across extractions, independent growth thresholds after transfer', () => {
  const at = '2026-01-01T00:00:00.000Z',
    week = 7 * 86400000;
  const legacy = { at, statements: 200 };
  const next = Date.parse(at) + week;
  const plan = { kind: 'sharedError', before: 100 };
  assert.equal(eligibleExtraction(legacy, plan, next - 1), false);
  assert.equal(eligibleExtraction(legacy, plan, next), true);
  const baseline = extractionBaseline(legacy, { kind: plan.kind, after: 96 }, new Date(next).toISOString());
  const transferred = portableBaseline({ ...baseline, sizes: { ...baseline.sizes, unknown: 1 } });
  assert.deepEqual(transferred.sizes, { view: 200, sharedError: 96 });
  assert.equal(eligibleExtraction(transferred, { before: 249 }, next + week), false);
  assert.equal(eligibleExtraction(transferred, { before: 250 }, next + week), true);
  assert.equal(eligibleExtraction(transferred, plan, next + week), false);
  assert.equal(eligibleExtraction(transferred, { ...plan, before: 120 }, next + week), true);
  assert.throws(() => portableBaseline({ ...baseline, sizes: { validation: -1 } }), /Invalid/);
});

test('a transferred consolidation baseline is independent of single module extractions', () => {
  const at = '2026-02-01T00:00:00.000Z',
    week = 7 * 86400000;
  const baseline = portableBaseline(
    extractionBaseline({ at, statements: 110, sizes: { validation: 110 } }, { kind: 'sharedGuard', after: 156 }, at)
  );
  assert.deepEqual(baseline.sizes, { validation: 110, sharedGuard: 156 });
  const next = Date.parse(at) + week;
  assert.equal(eligibleExtraction(baseline, { kind: 'sharedHelper', before: 156 }, next - 1), false);
  assert.equal(eligibleExtraction(baseline, { kind: 'sharedHelper', before: 156 }, next), true);
  assert.equal(eligibleExtraction(baseline, { kind: 'sharedGuard', before: 194 }, next), false);
  assert.equal(eligibleExtraction(baseline, { kind: 'sharedGuard', before: 195 }, next), true);
});
