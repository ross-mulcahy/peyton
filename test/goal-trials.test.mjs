import test from 'node:test';
import assert from 'node:assert/strict';
import { journeySignal } from '../lib/goal-journey.mjs';
import { productSignal, reviewProduct, activePolicy } from '../lib/goal-renewal.mjs';

const day = 86400000;
const date = n => new Date(Date.UTC(2026, 1, 1) + n * day).toISOString();
const saves = (succeeded, attempts = 20, days = 2) => ({ attempts, succeeded, days, conflicts: attempts - succeeded });
const lookups = (recovered, lookups = 20, days = 2) => ({
  days,
  attempts: 0,
  succeeded: 0,
  cancelled: 0,
  friction: 0,
  views: lookups,
  features: { search: lookups, filter: 0, edit: 0, create: 0, refresh: 0, inspect: 0 },
  funnel: {
    lookups,
    empty: lookups,
    recovered,
    edits: 0,
    completed: 0,
    validation: 0,
    corrected: 0,
    retries: 0,
    retrySuccess: 0
  }
});
function observe(state, n, current, changes = {}) {
  const { measurement } = state;
  const site = {
    status: 'healthy',
    outcome: { metric: 'saveSuccess', current, previous: saves(12), previousHash: measurement.baseline },
    ...changes
  };
  return reviewProduct({
    ...state,
    policy: activePolicy({ productPolicy: state.policy }, Date.parse(date(n))),
    site,
    delivery: measurement.delivery,
    at: date(n),
    saves: productSignal(site),
    journey: journeySignal(site)
  });
}
function release(n, state = {}, delivery = 'release-' + n) {
  return {
    history: [],
    policy: [],
    ...state,
    measurement: {
      at: date(n),
      title: 'Compare changes',
      metric: 'saveSuccess',
      status: 'measuring',
      baseline: 'prior-' + n,
      delivery
    }
  };
}

test('two mature misses beyond the rethink window pause only the affected metric until a fixed expiry', () => {
  const first = observe(release(0), 0, saves(10));
  assert.equal(first.policy[0].action, 'rethink');
  const next = observe(release(30, first), 30, saves(12));
  assert.equal(next.policy[0].action, 'cooldown');
  assert.equal(next.policy[0].until, date(58));
  assert.equal(next.trials.length, 2);
  const revised = observe(next, 31, saves(13, 22));
  assert.deepEqual(revised.policy, next.policy);
  assert.equal(revised.trials.length, 2);
  const helped = observe(revised, 32, saves(32, 41));
  assert.equal(helped.trials.length, 2);
  assert.equal(helped.trials[1].status, 'improved');
  assert.deepEqual(helped.policy, []);
  for (const earlier of [
    observe(release(0), 0, saves(5, 10)),
    observe(release(0), 0, saves(12, 20, 1)),
    observe(release(0), 0, saves(16))
  ]) {
    assert.equal(observe(release(30, earlier), 30, saves(12)).policy[0].action, 'rethink');
  }
  assert.equal(observe(release(30, first, 'release-0'), 30, saves(12)).policy[0].action, 'rethink');
  assert.equal(observe(release(90, first), 90, saves(12)).policy[0].action, 'rethink');
});

test('one trial per release survives a reversal and rejects shrinking, impossible or mismatched samples', () => {
  let state = observe(release(0), 0, saves(18));
  for (const invalid of [saves(17, 21), saves(20, 21), saves(18, 19), saves(19, 21, 1)]) {
    assert.deepEqual(observe(state, 1, invalid), state);
  }
  const prior = state;
  for (const previous of [saves(12, 20, 1), saves(13), saves(12, 21)]) {
    const outcome = { metric: 'saveSuccess', current: saves(18, 40), previous, previousHash: 'prior-0' };
    assert.deepEqual(observe(state, 1, null, { outcome }), prior);
  }
  state = observe(state, 1, saves(18, 30));
  state = observe(state, 2, saves(18, 40));
  assert.equal(state.history.length, 3);
  assert.equal(state.trials.length, 1);
  assert.equal(state.trials[0].reversal, true);
  assert.equal(state.trials[0].status, 'declined');
  assert.equal(state.trials[0].attempts, 40);
  assert.equal(state.trials[0].action, 'rethink');
  assert.deepEqual(observe(state, 2, saves(18, 40)), state);
  assert.deepEqual(observe(state, 7, saves(90, 112)), state);
});

test('guardrails require mature independent evidence, reject stale replacements and allow a recovered comparison', () => {
  const observeLookups = (state, n, current, previous = lookups(18), previousHash = 'prior-0') =>
    observe(state, n, saves(18), {
      journey: { metric: 'workflowCompletion', previousHash, current, previous }
    });
  let state = observeLookups(release(0), 0, lookups(1, 5));
  assert.equal(state.trials[0].guardrail, null);
  state = observeLookups(state, 1, lookups(12));
  assert.equal(state.trials[0].guardrail, 'lookupRecovery');
  assert.equal(state.trials[0].status, 'improved');
  assert.equal(state.trials[0].action, 'rethink');
  assert.equal(state.history.length, 1);
  for (const args of [
    [lookups(40, 48), lookups(17)],
    [lookups(40, 48), lookups(18), 'wrong'],
    [lookups(19)],
    [lookups(40, 48, 1)]
  ]) {
    assert.deepEqual(observeLookups(state, 2, ...args), state);
  }
  state = observeLookups(state, 2, lookups(40, 48));
  assert.equal(state.trials[0].guardrail, null);
  assert.deepEqual(state.policy, []);
  assert.equal(state.history.length, 1);
});

test('trial retention is capped by count and age, and expired sparse measurements never infer improvement', () => {
  let state;
  for (let n = 0; n < 15; n++) state = observe(release(n, state), n, saves(15));
  assert.equal(state.trials.length, 12);
  assert.equal(state.trials[0].at, date(3));
  state = observe(release(15, state), 22, saves(4, 4, 1));
  assert.equal(state.trials.length, 12);
  assert.equal(state.trials.at(-1).status, 'inconclusive');
  assert.equal(state.trials.at(-1).reliable, false);
  assert.equal(state.trials.at(-1).action, null);
  assert.deepEqual(observe(state, 105, saves(20)).trials, []);
});
