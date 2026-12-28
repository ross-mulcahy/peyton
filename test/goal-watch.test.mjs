import test from 'node:test';
import assert from 'node:assert/strict';
import { observeUsage, sustainedDeclines, usageView } from '../lib/goal-watch.mjs';
import { journeySignal } from '../lib/goal-journey.mjs';
import { productFocus, productSignal } from '../lib/goal-renewal.mjs';

const day = 86400000;
const time = n => Date.UTC(2026, 9, 15) + n * day;
const at = n => new Date(time(n)).toISOString();
const site = { id: 'a', runId: 'one', hash: 'release', status: 'healthy' };
const saves = (succeeded, attempts = 20, days = 2) =>
  productSignal({
    ...site,
    outcome: { metric: 'saveSuccess', current: { attempts, succeeded, conflicts: attempts - succeeded, days } }
  });
const observe = (old, n, signal, report = site) => observeUsage(old, report, signal, null, at(n));
const view = (watch, n) => usageView(watch, site.hash, time(n));

test('independent weekly checkpoints detect a sustained decline without a live predecessor and rotate after 90 dates', () => {
  const clean = observe(null, 0, saves(19));
  const first = observe(clean, 7, saves(17));
  assert.equal(view(first, 7)[0].status, 'watching');
  assert.equal(view(first, 7)[0].changePp, -10);
  assert.deepEqual(observe(first, 7.25, saves(10)), first);
  assert.deepEqual(observe(first, 13.99, saves(10)), first);
  assert.deepEqual(observe(first, 0, saves(8)), first);
  assert.deepEqual(view(first, 6), []);
  const second = observe(JSON.parse(JSON.stringify(first)), 14, saves(14));
  assert.deepEqual(view(second, 14), [
    {
      metric: 'saveSuccess',
      status: 'declined',
      at: at(14),
      baselineAt: at(0),
      attempts: 20,
      baselineAttempts: 20,
      changePp: -25
    }
  ]);
  assert.equal(sustainedDeclines(second, site, saves(14), null, time(14)).length, 1);
  assert.deepEqual(view(second, 21), []);
  const better = observe(second, 21, saves(18));
  assert.equal(view(better, 21)[0].status, 'recovered');
  assert.equal(view(observe(better, 28, saves(14)), 28)[0].status, 'watching');
  assert.equal(view(observe(better, 28, saves(18)), 28)[0].status, 'stable');
  const late = observe(second, 88, saves(15));
  assert.equal(view(late, 88)[0].status, 'watching');
  assert.deepEqual(view(late, 90), []);
  const next = observe(late, 90, saves(15));
  assert.equal(view(next, 90)[0].baselineAt, at(90));
  assert.equal(view(next, 90)[0].status, 'baseline');
});

test('sparse, stale, shifted and recovered windows do not earn priority or bridge missed weeks', () => {
  const baseline = observe(null, 0, saves(20));
  const first = observe(baseline, 7, saves(15));
  const second = observe(first, 14, saves(15));
  for (const signal of [null, saves(10, 20, 1), saves(10, 19), saves(22), saves(10, 20, 8)]) {
    assert.deepEqual(view(observe(first, 14, signal), 14), []);
    assert.deepEqual(sustainedDeclines(second, site, signal, null, time(14)), []);
  }
  assert.deepEqual(sustainedDeclines(second, site, saves(19), null, time(14)), []);
  assert.deepEqual(sustainedDeclines(second, site, saves(15), null, time(21)), []);
  assert.deepEqual(sustainedDeclines(second, { ...site, status: 'waiting' }, saves(15), null, time(14)), []);
  assert.equal(view(observe(first, 15, saves(15)), 15)[0].status, 'watching');
  for (const change of [{ id: 'b' }, { runId: 'two' }, { hash: 'other' }]) {
    const report = { ...site, ...change };
    const reset = observe(first, 14, saves(15), report);
    assert.equal(reset.samples[0].status, 'baseline');
    assert.deepEqual(sustainedDeclines(second, report, saves(15), null, time(14)), []);
  }
});

test('a late lookup decline can outrank current save conflicts only with fresh lookup friction and no pause', () => {
  const lookups = (empty, search = 10) =>
    journeySignal({
      ...site,
      journey: {
        metric: 'workflowCompletion',
        current: {
          days: 3,
          views: 10,
          attempts: 0,
          succeeded: 0,
          cancelled: 0,
          friction: 0,
          features: { edit: 10, create: 0, search, filter: 0, refresh: 0, inspect: 0 },
          funnel: {
            lookups: 25,
            empty,
            recovered: 0,
            edits: 0,
            completed: 0,
            validation: 0,
            corrected: 0,
            retries: 0,
            retrySuccess: 0
          }
        }
      }
    });
  const conflicts = saves(15);
  let watch;
  for (const n of [0, 7, 14]) watch = observeUsage(watch, site, conflicts, lookups(n ? 10 : 1), at(n));
  const focus = (journey, policy = [], last = null) =>
    productFocus(
      conflicts,
      journey,
      last,
      time(14),
      policy,
      null,
      sustainedDeclines(watch, site, conflicts, journey, time(14))
    );
  assert.equal(focus(lookups(10)), 'lookupRecovery');
  assert.equal(focus(lookups(10, 0)), 'saveSuccess');
  assert.equal(focus(lookups(4)), 'saveSuccess');
  assert.equal(focus(lookups(10), [{ metric: 'lookupRecovery', action: 'cooldown' }]), 'saveSuccess');
  assert.equal(focus(lookups(10), [], at(8)), null);
});
