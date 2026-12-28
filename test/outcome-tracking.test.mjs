import test from 'node:test';
import assert from 'node:assert/strict';
import { createOutcomeTracking, outcomeUnits, outcomeSummary } from '../lib/outcome-tracking.mjs';
import { outcomeComparisonMarkup } from '../public/outcome-comparison.js';

const iso = n => new Date(n).toISOString();
const buildInfo = { version: '0.49.0', build: 172 };
const projects = [{ id: 'p', name: 'Synthetic project', workspace: 'personal' }];
const ticket = (id, reviews = [], revision = 1) => ({ id, projectId: 'p', workspace: 'personal', revision, reviews });
const run = (id, ticketId, startedAt, revision = 1, usage = { inputTokens: 20, outputTokens: 5 }) => ({
  id,
  ticketId,
  projectId: 'p',
  type: 'execute',
  revision,
  provider: 'synthetic',
  model: 'fixture',
  effort: 'low',
  allowEdits: true,
  startedAt: iso(startedAt),
  endedAt: iso(startedAt + 100),
  usage
});
const decision = (kind, at, revision = 1) => ({ id: `${kind}-${at}`, revision, decision: kind, at: iso(at) });

function fixture() {
  let version = 0,
    at = 10000;
  const rows = new Map(
    Object.entries({ projects, tickets: [], runs: [], local_settings: [] }).map(([name, list]) => [
      name,
      new Map(list.map(row => [row.id, structuredClone(row)]))
    ])
  );
  const notifications = [];
  const store = {
    all: name => [...rows.get(name).values()].map(row => structuredClone(row)),
    get: (name, id) => {
      const row = rows.get(name).get(id);
      if (!row) throw Error('Missing');
      return structuredClone(row);
    },
    put: (name, row) => {
      rows.get(name).set(row.id, structuredClone(row));
      version++;
      return row;
    },
    version: () => version
  };
  return {
    store,
    notifications,
    setTime: n => (at = n),
    tracker: () => createOutcomeTracking({ store, buildInfo, clock: () => at, notify: n => notifications.push(n) })
  };
}

test('AI-15: first-review results include rejected, pending and superseded revisions; missing tokens remain unknown', () => {
  const tickets = [
    ticket('a', [decision('request_changes', 300), decision('accept', 600), decision('request_changes', 800)]),
    ticket('b'),
    ticket('c', [], 2)
  ];
  const runs = [run('a1', 'a', 100, 1, null), run('a2', 'a', 400, 1, null), run('b1', 'b', 100), run('c1', 'c', 100)];
  const units = outcomeUnits({ tickets, runs, projects, at: 1000 });
  const summary = outcomeSummary(units);
  assert.equal(summary.started, 3);
  assert.equal(summary.reviewed, 1);
  assert.equal(summary.acceptedFirst, 0);
  assert.equal(summary.firstReviewRate, 0);
  assert.equal(summary.pending, 1);
  assert.equal(summary.superseded, 1);
  assert.equal(summary.reopened, 1);
  assert.equal(summary.ownerReworkAiRuns, 1);
  assert.equal(summary.medianTokens, null);
  assert.equal(summary.acceptedWithTokenCoverage, 0);
});

test('AI-15: automatic baseline survives restart and later owner decisions; carryover is separate', () => {
  const f = fixture();
  f.store.put('tickets', ticket('old', [decision('request_changes', 300)]));
  f.store.put('runs', run('old1', 'old', 100));
  let tracker = f.tracker();
  const frozen = f.store.all('local_settings')[0];
  assert.equal(tracker.read('personal').before.firstReviewRate, 0);
  f.setTime(20000);
  f.store.put('tickets', ticket('old', [decision('request_changes', 300), decision('accept', 15000)]));
  f.store.put('runs', run('old2', 'old', 12000));
  f.store.put('tickets', ticket('new', [decision('accept', 19000)]));
  f.store.put('runs', run('new1', 'new', 17000));
  tracker = f.tracker();
  const report = tracker.read('personal');
  assert.deepEqual(f.store.all('local_settings')[0], frozen);
  assert.equal(report.before.reviewed, 1);
  assert.equal(report.before.acceptedFirst, 0);
  assert.equal(report.after.reviewed, 1);
  assert.equal(report.after.acceptedFirst, 1);
  assert.equal(report.carryover.started, 1);
  assert.equal(report.cutoff, iso(10000));
  assert.equal(tracker.read('work').after.started, 0);
});

test('AI-15: checkpoint is announced once without opening a page or asking for approval; later deletion does not erase failed work', () => {
  const f = fixture(),
    tracker = f.tracker();
  f.setTime(30000);
  for (let i = 0; i < 20; i++) {
    f.store.put('tickets', {
      ...ticket(`new${i}`, [decision(i ? 'accept' : 'request_changes', 20000)]),
      ...(i ? {} : { deletedAt: iso(25000) })
    });
    f.store.put('runs', run(`run${i}`, `new${i}`, 15000));
  }
  tracker.sync();
  assert.equal(f.notifications.length, 1);
  assert.equal(f.notifications[0].kind, 'complete');
  assert.equal(tracker.read('personal').after.reviewed, 20);
  assert.equal(tracker.read('personal').after.acceptedFirst, 19);
  assert.equal(tracker.read('personal').checkpoint.reached, true);
  tracker.sync();
  f.tracker().sync();
  assert.equal(f.notifications.length, 1);
});

test('AI-15: outcome markup escapes project names and labels empty results honestly', () => {
  const f = fixture(),
    tracker = f.tracker();
  f.store.put('projects', { ...projects[0], name: '<img src=x onerror=alert(1)>' });
  const markup = String(outcomeComparisonMarkup(tracker.read('personal')));
  assert.match(markup, /No new owner-reviewed revisions yet/);
  assert.match(markup, /scope="col"/);
  assert.match(markup, /scope="row"/);
  assert.match(markup, /&lt;img/);
  assert.doesNotMatch(markup, /<img/);
  assert.doesNotMatch(markup, /<button/);
});

test('outcome tracking reads activity only to fill missing accepted token counters', () => {
  const f = fixture();
  const calls = [];
  f.store.runEvents = id => {
    calls.push(id);
    return [{ type: 'usage', usage: { input_tokens: 10, output_tokens: 8 } }];
  };
  f.store.put('tickets', ticket('accepted', [decision('accept', 600)]));
  f.store.put('tickets', ticket('pending'));
  f.store.put('runs', run('complete', 'accepted', 100));
  f.store.put('runs', run('partial', 'accepted', 300, 1, { inputTokens: 12 }));
  f.store.put('runs', run('unknown', 'pending', 300, 1, null));
  const tracker = f.tracker();
  // First launch computes both the frozen baseline and the current comparison.
  assert.deepEqual(calls, ['partial', 'partial']);
  assert.equal(tracker.read('personal').before.medianTokens, 45);
  assert.deepEqual(calls, ['partial', 'partial']);
});
