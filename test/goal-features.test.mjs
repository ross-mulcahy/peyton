import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore } from '../lib/store.mjs';
import { createProviders, meteredProviders, workerProviders } from '../lib/providers.mjs';
import { createGoalCare } from '../lib/goal-care.mjs';
import { architectureRequest } from '../lib/goal-architecture.mjs';
import { roadmapRequest } from '../lib/goal-structure.mjs';
import { portableFeature, portableRoadmap, shippedSignals, overlapsDelivery } from '../lib/goal-features.mjs';
import { runCodex } from '../lib/workers.mjs';

const day = 86400000;
const filter = {
  title: 'Show urgent tasks',
  requirements: 'Focus on tasks due today.',
  acceptance: '1. Filter urgent tasks. 2. Reset to all tasks.'
};
const sort = { title: 'Sort by date', requirements: 'Find overdue work.', acceptance: '1. Sort tasks by due date.' };

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'roadmap-test-'));
  const store = createStore(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let now = Date.now();
  const active = new Map(),
    turns = [],
    launches = [];
  const state = {
    allowed: workerProviders,
    tickets: [filter, { ...filter, title: 'Show Urgent Tasks!' }, sort],
    usage: { input_tokens: 100, output_tokens: 50 }
  };
  const worker = async request => {
    turns.push(request);
    state.during?.(request);
    request.onEvent({ type: 'usage', usage: state.usage });
    return { summary: 'Do not retain raw diagnostics', tickets: state.tickets };
  };
  const app = {
    store,
    active,
    allowedProviders: () => state.allowed,
    providers: createProviders(
      Object.fromEntries(workerProviders.map(p => [p, worker])),
      Object.fromEntries(workerProviders.map(p => [p, async () => ({ available: state.ready !== false })]))
    ),
    hasActive: () => active.size > 0,
    queue: { preferences: () => ({ paused: false }) }
  };
  const add = (id, previousProjectId = null, count = 5) => {
    store.put('projects', {
      id,
      workspace: 'personal',
      goalProject: true,
      goalApi: true,
      goalWeb: true,
      goalPersistent: true,
      goalSelfHosted: true,
      previousProjectId,
      initialTree: previousProjectId + '-hash',
      brief: 'Subsequent change',
      path: '/private/raw-path',
      ...(!previousProjectId
        ? {
            ownershipContext: {
              goal: 'Help users manage their tasks',
              tickets: [{ title: 'Add tasks', acceptance: 'Create a task.' }]
            }
          }
        : {})
    });
    store.put('local_settings', {
      id: 'autopilot:' + id,
      projectId: id,
      runId: id + '-run',
      status: 'finished',
      delivery: { hash: id + '-hash', tests: { count }, receipts: [{ tree: id + '-hash', imported: true }] }
    });
  };
  add('a');
  const restart = () =>
    createGoalCare(app, {
      clock: () => now,
      readSites: () => (state.site ? new Map([['a', state.site]]) : new Map()),
      replay: async (_, p) => ({
        status: 'passed',
        hints: state.hints,
        architecture: state.architecture,
        web: state.web ?? p.id
      }),
      launch: async (_, input, reserve) => {
        reserve(state.nextProject ?? 'b');
        launches.push(input);
      }
    });
  const care = restart();
  const config = (changes = {}) => care.configure({ projectId: 'a', enabled: true, ...changes });
  return {
    care,
    config,
    restart,
    state,
    turns,
    launches,
    add,
    store,
    advance: (days = 1) => {
      now += day * days;
    }
  };
}

test('planning is separate opt-in, bounded and private, and a delivered feature needs a changed web build and new tests', async t => {
  const { care, config, restart, turns, launches, add, advance, store } = fixture(t);
  config();
  await care.tick();
  assert.equal(turns.length, 0);
  config({ roadmap: true });
  await Promise.all([care.tick(), care.tick()]);
  assert.equal(turns.length, 1);
  const { run, prompt, credentials, directory } = turns[0];
  assert.ok(run.featureRoadmap && run.benchmarkTextOnly && run.efficiency.skills.length);
  assert.equal(run.tokenAllowance, 100000);
  assert.equal(run.allowEdits, false);
  assert.equal(credentials, null);
  assert.equal(existsSync(directory), false);
  assert.match(prompt, /Help users manage their tasks/);
  assert.match(prompt, /Create a task/);
  assert.doesNotMatch(prompt, /raw-path/);
  assert.doesNotMatch(JSON.stringify(store.get('runs', run.id)), /raw diagnostics/);
  const a = care.snapshot().a;
  assert.equal(a.roadmapUsage, 150);
  assert.equal(a.roadmapRemaining, 0);
  assert.deepEqual(
    a.backlog.map(x => [x.title, x.priority]),
    [
      [filter.title, 1],
      [sort.title, 2]
    ]
  );
  config({ enabled: false });
  await restart().tick();
  assert.equal(launches.length, 0);
  config();
  await restart().tick();
  assert.equal(launches.length, 1);
  assert.equal(launches[0][roadmapRequest], true);
  assert.ok(launches[0].goal.includes(filter.acceptance));
  assert.equal(launches[0].maxMinutes, 20);
  add('b', 'a', 6);
  await restart().tick();
  assert.equal(care.snapshot().b.roadmapArchive[0].status, 'verified');
  assert.equal(launches.length, 1);
  config({ projectId: 'b', dismiss: a.backlog[1].id });
  assert.equal(care.snapshot().b.roadmapArchive.at(-1).status, 'dismissed');
  assert.throws(() => config({ projectId: 'b', roadmap: true, renew: true }), /allowance/);
  advance();
  await restart().tick();
  assert.equal(turns.length, 1);
  config({ projectId: 'b', roadmap: true, renew: true });
  await restart().tick();
  assert.equal(turns.length, 2);
  assert.equal(care.snapshot().b.backlog.length, 0);
});

test('a same-web or same-count successor never confirms a feature', async t => {
  for (const [web, count] of [
    ['a', 7],
    ['new', 5]
  ]) {
    const { state, care, config, add } = fixture(t);
    config({ roadmap: true });
    await care.tick();
    await care.tick();
    add('b', 'a', count);
    state.web = web;
    await care.tick();
    assert.equal(care.snapshot().b.roadmapArchive[0].status, 'unconfirmed');
  }
});

test('planning reservations survive cancellation, invalid proposals, usage failures and policy changes', async t => {
  for (const setup of [
    s => {
      s.tickets = [{ ...sort, title: 'Send credentials' }];
    },
    s => {
      s.usage = null;
    },
    s => {
      s.usage.input_tokens = 100001;
    },
    s => {
      s.during = () => {
        s.allowed = meteredProviders;
      };
    },
    s => {
      s.during = ({ onEvent }) => onEvent({ type: 'mcp_tool_call' });
    },
    (s, config) => {
      s.during = () => config({ enabled: false });
    }
  ]) {
    const { care, config, advance, state, restart, turns, launches } = fixture(t);
    config({ roadmap: true });
    setup(state, config);
    await care.tick();
    assert.equal(care.snapshot().a.roadmapStatus, 'unavailable');
    assert.equal(care.snapshot().a.roadmapRemaining, 0);
    advance();
    config();
    await restart().tick();
    assert.equal(turns.length, 1);
    assert.equal(launches.length, 0);
  }
});

test('metered-only workspaces, queued owner goals and handed-off families never start planning', async t => {
  const { care, config, state, turns, launches, store } = fixture(t);
  state.allowed = meteredProviders;
  config({ roadmap: true });
  await care.tick();
  state.allowed = workerProviders;
  config({ brief: 'Show owners' });
  await care.tick();
  assert.equal(launches[0].goal, 'Show owners');
  assert.equal(launches[0][roadmapRequest], undefined);
  store.put('local_settings', { id: 'goal-care:a', enabled: true, roadmap: true, handedOff: true });
  await care.tick();
  assert.deepEqual(care.snapshot(), {});
  assert.throws(() => config(), /latest/);
  assert.equal(turns.length, 0);
});

test('portable roadmap data drops local metadata, rejects invalid items and stays opt-in', async t => {
  const { care, config, state } = fixture(t);
  state.tickets = [{ ...sort, title: 'Add tasks' }, { ...sort, acceptance: 'Use curl' }, filter];
  config({ roadmap: true });
  await care.tick();
  const a = care.snapshot().a;
  assert.equal(a.backlog.length, 1);
  const item = a.backlog[0];
  assert.deepEqual(portableFeature({ ...item, path: 'local' }), item);
  assert.throws(() => portableFeature({ ...item, priority: 0 }), /Invalid/);
  assert.throws(() => portableRoadmap({ ...a, roadmapAt: 'not a date' }), /Invalid/);
  assert.equal(portableRoadmap(a).history, undefined);
  assert.equal(portableRoadmap({ enabled: true }).roadmap, false);
  config({ roadmap: false });
  assert.equal(care.snapshot().a.backlog.length, 0);
});

test('roadmap dispatch refuses tools, edits, credentials and metered backends before running a provider', async () => {
  const provider = workerProviders.find(p => !meteredProviders.includes(p));
  const run = { provider, type: 'scope', featureRoadmap: true, allowEdits: false, benchmarkTextOnly: true };
  for (const patch of [
    { allowEdits: true },
    { benchmarkTextOnly: false },
    { type: 'execute' },
    { provider: meteredProviders[0] }
  ])
    await assert.rejects(runCodex({ run: { ...run, ...patch } }), /tool-free/);
  await assert.rejects(runCodex({ run, credentials: {} }), /tool-free/);
});

test('a fresh coordinator waits for subscription sign-in without spending a planning turn', async t => {
  const { care, state, turns, config, advance } = fixture(t);
  state.ready = false;
  config({ roadmap: true });
  await care.tick();
  assert.equal(turns.length, 0);
  assert.equal(care.snapshot().a.roadmapAt, null);
  state.ready = true;
  advance();
  await care.tick();
  assert.equal(turns.length, 1);
});

test('verified control hints suppress duplicate proposals at planning and before launch without exposing source', async t => {
  const { care, state, turns, config, launches } = fixture(t);
  const hints = shippedSignals(new Map([['/main.js', { body: Buffer.from("input('search','PrivateLabel')") }]]));
  assert.deepEqual(hints, ['search']);
  const search = { ...filter, title: 'Find records by name' };
  state.hints = hints;
  state.tickets = [search, sort];
  config({ roadmap: true });
  await care.tick();
  assert.match(turns[0].prompt, /existingControls.*search/);
  assert.doesNotMatch(turns[0].prompt, /PrivateLabel/);
  assert.deepEqual(
    care.snapshot().a.backlog.map(b => b.title),
    [sort.title]
  );
  const f = fixture(t);
  f.state.tickets = [search, sort];
  f.config({ roadmap: true });
  await f.care.tick();
  f.state.hints = hints;
  await f.care.tick();
  assert.ok(f.launches[0].goal.includes(sort.title));
  assert.equal(f.care.snapshot().a.roadmapArchive[0].status, 'overlap');
  assert.equal(launches.length, 0);
});

test('continuous renewal backs off after repeated empty or interrupted cycles and retains the daily reservation across restart', async t => {
  const { config, state, turns, care, restart, advance } = fixture(t);
  assert.throws(() => config({ continuous: true }), /maintenance/);
  assert.throws(() => config({ roadmap: true, continuous: 1 }), /maintenance/);
  state.tickets = [];
  config({ roadmap: true, continuous: true });
  for (const [index, days] of [1, 2, 4, 7, 7].entries()) {
    await restart().tick();
    const s = care.snapshot().a;
    assert.equal(s.cycleCount, index + 1);
    assert.equal(Date.parse(s.renewAt) - Date.parse(s.roadmapAt), days * day);
    advance(days - 0.25);
    await restart().tick();
    assert.equal(turns.length, index + 1);
    advance(0.25);
  }
  state.tickets = [sort];
  await restart().tick();
  assert.equal(care.snapshot().a.backlog.length, 1);
  assert.equal(care.snapshot().a.renewAt, null);
  assert.equal(turns.length, 6);
  config({ roadmap: true, continuous: false, dismiss: care.snapshot().a.backlog[0].id });
  advance(8);
  await restart().tick();
  assert.equal(turns.length, 6);
  config({ roadmap: true, continuous: true });
  await restart().tick();
  assert.equal(turns.length, 7);
  assert.equal(care.snapshot().a.backlog.length, 0);
  config({ enabled: false });
  advance(8);
  await care.tick();
  assert.equal(turns.length, 7);
});

const conflict = {
  title: 'Keep drafts on edit conflict',
  requirements: 'Keep drafts when someone saves first.',
  acceptance: 'Show both versions before saving.'
};
const stats = (succeeded, conflicts) => ({ succeeded, conflicts, attempts: succeeded + conflicts, days: 1 });
function live(id, current, previous = null, previousHash = 'a-hash') {
  return {
    id,
    status: 'healthy',
    runId: id + '-run',
    hash: id + '-hash',
    outcome: { metric: 'saveSuccess', current, previous, previousHash }
  };
}

test('planning targets repeated conflicts, measures only the verified successor, and feeds the next cycle', async t => {
  const { turns, care, state, config, advance, launches, add, restart } = fixture(t);
  const before = stats(6, 4);
  state.site = live('a', { ...before, private: 'private-payload' });
  state.tickets = [sort, conflict, filter];
  config({ roadmap: true, continuous: true });
  await care.tick();
  assert.equal(care.snapshot().a.backlog.length, 1);
  assert.equal(care.snapshot().a.backlog[0].target, 'saveSuccess');
  assert.doesNotMatch(turns[0].prompt, /private-payload|a-hash/);
  await restart().tick();
  assert.equal(launches.length, 1);
  assert.match(launches[0].goal, /stale-save/);
  add('b', 'a', 6);
  state.site = live('b', stats(4, 0), before);
  await care.tick();
  assert.equal(care.snapshot().b.productOutcome.status, 'measuring');
  advance();
  state.site = live('b', stats(10, 0), before, 'other');
  await restart().tick();
  assert.equal(care.snapshot().b.productOutcome.status, 'measuring');
  assert.equal(turns.length, 1);
  advance();
  state.site = live('b', stats(9, 1), before);
  await restart().tick();
  const after = care.snapshot().b;
  assert.equal(after.productOutcome.status, 'improved');
  assert.equal(after.productOutcome.changePp, 30);
  assert.equal(after.cycleCount, 2);
  assert.match(turns[1].prompt, /"lastOutcome":\{.*"improved"/);
  assert.doesNotMatch(turns[1].prompt, /a-hash|private-payload/);
  assert.deepEqual(
    after.backlog.map(x => x.title),
    [sort.title, filter.title]
  );
  assert.equal(after.roadmapArchive[0].status, 'verified');
});

test('obsolete targeting retires when the save rate recovers before a build', async t => {
  const { care, state, config, launches } = fixture(t);
  state.site = live('a', stats(6, 4));
  state.tickets = [conflict];
  config({ roadmap: true, continuous: true });
  await care.tick();
  state.site = live('a', stats(30, 4));
  await care.tick();
  assert.equal(launches.length, 0);
  assert.equal(care.snapshot().a.roadmapArchive[0].status, 'retired');
});

test('missing outcomes expire and never block owner requests or turn thin evidence into success', async t => {
  for (const owner of [false, true]) {
    const { care, state, config, launches, add, advance, turns } = fixture(t);
    state.site = live('a', stats(6, 4));
    state.tickets = [conflict];
    config({ roadmap: true, continuous: true });
    await care.tick();
    await care.tick();
    add('b', 'a', 6);
    state.site = undefined;
    await care.tick();
    advance(owner ? 1 : 7);
    if (owner) config({ projectId: 'b', brief: 'Show timelines' });
    await care.tick();
    if (owner) assert.equal(launches.at(-1).goal, 'Show timelines');
    else {
      assert.equal(care.snapshot().b.productOutcome.status, 'inconclusive');
      assert.equal(turns.length, 2);
    }
  }
});

test('rolling policy is portable without site measurements or extra authority', () => {
  const state = {
    continuous: true,
    cycleCount: 3,
    roadmap: true,
    dryCycles: 2,
    productSignal: { private: 'private' },
    targetAt: new Date().toISOString()
  };
  const policy = portableRoadmap(state);
  assert.equal(policy.cycleCount, 3);
  assert.equal(policy.dryCycles, 2);
  assert.equal(policy.continuous, true);
  assert.equal(policy.productSignal, undefined);
  assert.throws(() => portableRoadmap({ ...state, roadmap: false }), /Invalid/);
  assert.throws(() => portableRoadmap({ ...state, dryCycles: 20 }), /Invalid/);
});

test('a restatement of the fixed access boundary cannot authorize a broader proposal', async t => {
  const { care, state, config } = fixture(t);
  const constraint =
    'Use existing local records and permissions, preserve revision checks and require an explicit save.';
  state.tickets = [
    { ...conflict, requirements: 'Keep drafts. ' + constraint },
    { ...sort, requirements: 'Change existing local records and permissions.' },
    { ...filter, requirements: constraint + ' Request additional permissions.' }
  ];
  config({ roadmap: true });
  await care.tick();
  const queue = care.snapshot().a.backlog;
  assert.equal(queue.length, 1);
  assert.equal(
    queue[0].reason,
    'Keep drafts. Keep current access unchanged, preserve revision checks and require an explicit save.'
  );
});

test('fresh evidence can move a focused fix ahead of remaining features without replacing them', async t => {
  const { state, care, config, advance, turns, launches, add } = fixture(t);
  config({ roadmap: true, continuous: true });
  await care.tick();
  const previous = care.snapshot().a.backlog[1];
  await care.tick();
  add('b', 'a', 6);
  state.site = live('b', stats(6, 4));
  state.tickets = [sort, conflict];
  advance();
  await care.tick();
  assert.equal(turns.length, 2);
  const items = care.snapshot().b.backlog;
  assert.equal(items.length, 2);
  assert.equal(items[0].target, 'saveSuccess');
  assert.equal(items[1].id, previous.id);
  assert.deepEqual(
    items.map(i => i.priority),
    [1, 2]
  );
  assert.match(turns[1].prompt, /"queued":\["Sort by date"\]/);
  config({ projectId: 'b', brief: 'Add a chart' });
  await care.tick();
  assert.equal(launches.at(-1).goal, 'Add a chart');
});

test('missing site evidence cannot stall an unused queued target indefinitely', async t => {
  const { state, care, config, advance, launches } = fixture(t);
  state.site = live('a', stats(6, 4));
  state.tickets = [conflict];
  config({ roadmap: true });
  await care.tick();
  state.site = undefined;
  await care.tick();
  assert.equal(care.snapshot().a.backlog.length, 1);
  advance(7);
  await care.tick();
  assert.equal(care.snapshot().a.backlog.length, 0);
  assert.equal(launches.length, 0);
});

test('workflow friction prioritises a bounded editor change and compares editor exits on the intended release', async t => {
  const { care, state, turns, launches, config, add, advance, restart } = fixture(t);
  const sample = (succeeded, friction) => ({
    days: 1,
    views: 4,
    attempts: 6,
    succeeded,
    friction,
    cancelled: 0,
    features: { search: 3, edit: 2, create: 0, filter: 2, inspect: 0, refresh: 0, private: 'never-send' }
  });
  const before = sample(3, 3);
  state.site = { ...live('a', stats(8, 0)), journey: { metric: 'workflowCompletion', current: before } };
  state.tickets = [
    sort,
    {
      title: 'Help correct errors in the editor',
      requirements: 'Keep drafts on invalid input.',
      acceptance: 'Highlight missing required fields.'
    }
  ];
  config({ roadmap: true, continuous: true });
  await care.tick();
  assert.equal(care.snapshot().a.backlog[0].target, 'workflowCompletion');
  assert.match(turns[0].prompt, /"search":3/);
  assert.doesNotMatch(turns[0].prompt, /never-send/);
  await restart().tick();
  assert.match(launches[0].goal, /error recovery/);
  add('b', 'a', 6);
  state.site = {
    ...live('b', stats(9, 1), stats(6, 4)),
    journey: { metric: 'workflowCompletion', current: sample(6, 0), previous: before, previousHash: 'wrong' }
  };
  await restart().tick();
  assert.equal(care.snapshot().b.productOutcome.status, 'measuring');
  state.site.journey.previousHash = 'a-hash';
  advance();
  await restart().tick();
  assert.equal(care.snapshot().b.productOutcome.changePp, 50);
  assert.equal(care.snapshot().b.productOutcome.metric, 'workflowCompletion');
});

test('planning turns share a separate rolling allowance, including paused and failed families', async t => {
  const { care, config, store, turns, restart, advance } = fixture(t);
  for (let i = 0; i < 6; i++)
    store.put('local_settings', { id: 'goal-care:past' + i, roadmapAt: new Date().toISOString(), enabled: false });
  config({ roadmap: true, continuous: true });
  await care.tick();
  assert.equal(turns.length, 0);
  assert.equal(care.snapshot().a.roadmapRemaining, 1);
  advance(1.1);
  await restart().tick();
  assert.equal(turns.length, 1);
});

const opportunity = { path: 'web/app.mjs', before: 400, limit: 360, reason: 'Mixed concerns' };
test('only ongoing ownership requests an extraction, with no repeat until meaningful regrowth', async t => {
  const { care, state, config, launches, add, advance, store, restart } = fixture(t);
  state.architecture = opportunity;
  config();
  await care.tick();
  assert.equal(launches.length, 0);
  config({ roadmap: true, continuous: true });
  await care.tick();
  assert.deepEqual(launches[0][architectureRequest], opportunity);
  add('b', 'a', 6);
  const mission = store.get('local_settings', 'autopilot:b');
  mission.delivery.architecture = { before: 400, after: 300, extracted: 100 };
  store.put('local_settings', mission);
  state.tickets = [];
  await restart().tick();
  assert.equal(care.snapshot().b.architecture.after, 300);
  advance(6);
  await restart().tick();
  assert.equal(launches.length, 1);
  advance(3);
  state.architecture = { ...opportunity, before: 310 };
  await restart().tick();
  assert.equal(launches.length, 1);
  advance(1);
  state.architecture = opportunity;
  await restart().tick();
  assert.equal(launches.length, 2);
});
test('a failed structural follow-up releases the pending assessment without an automatic repeat', async t => {
  const { care, state, config, launches, advance, store, restart } = fixture(t);
  state.architecture = opportunity;
  state.tickets = [];
  config({ roadmap: true, continuous: true });
  await care.tick();
  advance(2);
  await restart().tick();
  assert.equal(store.get('local_settings', 'goal-care:a').assessment, null);
  assert.equal(launches.length, 1);
});

test('sustained empty results drive one focused feature and an attributable release comparison', async t => {
  const { care, state, turns, launches, config, add, restart } = fixture(t);
  const sample = recovered => ({
    days: 1,
    views: 6,
    attempts: 0,
    succeeded: 0,
    cancelled: 0,
    friction: 0,
    features: { search: 6, edit: 0, create: 0, filter: 0, inspect: 0, refresh: 0 },
    funnel: {
      lookups: 6,
      empty: 6,
      recovered,
      edits: 0,
      completed: 0,
      validation: 0,
      corrected: 0,
      retries: 0,
      retrySuccess: 0,
      query: 'never-send'
    }
  });
  const before = sample(2);
  state.site = { ...live('a', stats(0, 0)), journey: { metric: 'workflowCompletion', current: before } };
  state.hints = ['search'];
  state.tickets = [
    sort,
    {
      title: 'Clear search when no results remain',
      requirements: 'Return to all tasks.',
      acceptance: 'Reset filters when the search is empty.'
    }
  ];
  config({ roadmap: true, continuous: true });
  await care.tick();
  assert.equal(care.snapshot().a.backlog[0].target, 'lookupRecovery');
  assert.match(turns[0].prompt, /"recovered":2/);
  assert.doesNotMatch(turns[0].prompt, /never-send/);
  await restart().tick();
  assert.match(launches[0].goal, /Improve recovery/);
  add('b', 'a', 6);
  state.site = {
    ...live('b', stats(0, 0)),
    journey: { metric: 'workflowCompletion', current: sample(6), previous: before, previousHash: 'a-hash' }
  };
  await restart().tick();
  const outcome = care.snapshot().b.productOutcome;
  assert.equal(outcome.metric, 'lookupRecovery');
  assert.equal(outcome.changePp, 67);
});

test('fresh samples can reverse an early result, trigger a different approach and suspend a second miss', async t => {
  const { care, state, turns, launches, config, advance, restart, add, store } = fixture(t);
  const prior = stats(6, 4);
  state.site = live('a', prior);
  state.tickets = [conflict];
  config({ roadmap: true, continuous: true });
  await care.tick();
  await restart().tick();
  add('b', 'a', 6);
  state.site = live('b', stats(5, 0), prior);
  await restart().tick();
  assert.equal(care.snapshot().b.productOutcome.changePp, 40);
  assert.deepEqual(care.snapshot().b.productPolicy, []);
  advance();
  state.site = live('b', { ...stats(5, 6), internal: 'private-field' }, prior);
  state.tickets = [{ ...conflict, title: 'Compare drafts on conflict' }];
  await restart().tick();
  const after = care.snapshot().b;
  assert.equal(after.productOutcome.status, 'declined');
  assert.equal(after.productPolicy[0].action, 'rethink');
  assert.deepEqual(
    after.productHistory.map(r => [r.status, r.initial]),
    [
      ['improved', true],
      ['declined', false]
    ]
  );
  assert.equal(after.backlog.length, 0);
  assert.match(turns.at(-1).prompt, /"productHistory":\[\{"metric":"saveSuccess","status":"improved"/);
  assert.doesNotMatch(turns.at(-1).prompt, /private-field|a-hash|b-hash|baselineAttempts/);
  const next = {
    ...conflict,
    title: 'Keep a copy of the draft after conflict',
    acceptance: 'After a conflict, copy the draft for later.'
  };
  state.tickets = [{ ...conflict, title: 'Compare drafts on conflict' }, next];
  advance(6);
  await restart().tick();
  assert.deepEqual(
    care.snapshot().b.backlog.map(x => x.title),
    [next.title]
  );
  assert.match(turns.at(-1).prompt, /"action":"rethink"/);
  assert.equal(care.snapshot().b.productHistory.length, 2);
  state.nextProject = 'c';
  await restart().tick();
  assert.equal(launches.length, 2);
  assert.equal(store.get('local_settings', 'goal-care:a').assessment.alternative, true);
  add('c', 'b', 7);
  state.site = live('c', stats(5, 6), stats(5, 6), 'b-hash');
  await restart().tick();
  assert.equal(care.snapshot().c.productPolicy[0].action, 'cooldown');
  assert.deepEqual(
    care.snapshot().c.productHistory.map(r => r.initial),
    [true, false, true]
  );
  const end = care.snapshot().c.productPolicy[0].until;
  state.tickets = [{ ...conflict, title: 'Another conflict fix' }, sort];
  advance(7);
  await restart().tick();
  assert.deepEqual(
    care.snapshot().c.backlog.map(x => x.title),
    [sort.title]
  );
  assert.equal(care.snapshot().c.productPolicy[0].until, end);
  assert.match(turns.at(-1).prompt, /"target":null/);
  assert.match(turns.at(-1).prompt, /"action":"cooldown"/);
  advance(21);
  assert.deepEqual(care.snapshot().c.productPolicy, []);
});

test('one disappointing result never counts twice and changed baselines cannot influence it', async t => {
  const { care, state, config, advance, restart, add } = fixture(t);
  const prior = stats(7, 3);
  state.site = live('a', prior);
  state.tickets = [conflict];
  config({ roadmap: true, continuous: true });
  await care.tick();
  await care.tick();
  add('b', 'a', 6);
  state.site = live('b', stats(5, 5), prior);
  await restart().tick();
  const first = care.snapshot().b;
  for (const site of [
    live('b', stats(10, 5), prior, 'wrong'),
    live('b', stats(11, 5), stats(5, 5)),
    live('b', stats(12, 5), stats(7, 4)),
    live('b', stats(6, 0), prior)
  ]) {
    state.site = site;
    advance(0.25);
    await restart().tick();
    assert.deepEqual(care.snapshot().b.productHistory, first.productHistory);
  }
  state.site = live('b', stats(5, 7), prior);
  advance();
  await restart().tick();
  assert.deepEqual(care.snapshot().b.productPolicy, first.productPolicy);
  state.site = live('b', stats(33, 7), prior);
  advance();
  await restart().tick();
  assert.deepEqual(care.snapshot().b.productPolicy, []);
  assert.equal(care.snapshot().b.productOutcome.status, 'improved');
});

test('handoff carries bounded scheduling policy only, with no release observations or authority', () => {
  const until = new Date().toISOString();
  const policy = { metric: 'saveSuccess', action: 'cooldown', until };
  const input = {
    productPolicy: [{ ...policy, delivery: 'private' }],
    productHistory: [{ changePp: 32 }],
    productOutcome: { title: 'private' }
  };
  const moved = portableRoadmap(input);
  assert.deepEqual(moved.productPolicy, [policy]);
  assert.equal(moved.productHistory, undefined);
  assert.equal(moved.productOutcome, undefined);
  for (const other of [{ action: 'override' }, { until: 'invalid' }, { metric: 'untrusted' }]) {
    assert.throws(() => portableRoadmap({ productPolicy: [{ ...policy, ...other }] }), /Invalid/);
  }
  assert.throws(() => portableRoadmap({ productPolicy: [policy, policy] }), /Invalid/);
});

test('a paused objective does not crowd out unrelated backup alerts or editor issues', async t => {
  const { care, state, turns, config, store } = fixture(t);
  state.site = {
    ...live('a', stats(4, 4)),
    journey: {
      metric: 'workflowCompletion',
      current: {
        days: 1,
        views: 4,
        attempts: 6,
        succeeded: 2,
        friction: 3,
        cancelled: 0,
        features: { search: 0, edit: 4, create: 0, filter: 0, inspect: 0, refresh: 0 }
      }
    }
  };
  const editor = {
    title: 'Fix invalid editor entries',
    requirements: 'Keep drafts on validation failure.',
    acceptance: 'Highlight missing fields.'
  };
  const backup = {
    title: 'Highlight stale backups',
    requirements: 'Show outdated backups.',
    acceptance: 'Mark backups after the seventh day.'
  };
  config({ roadmap: true, continuous: true });
  const prior = store.get('local_settings', 'goal-care:a');
  const until = new Date(Date.now() + day).toISOString();
  const pause = metric => ({ metric, action: 'cooldown', until });
  store.put('local_settings', { ...prior, productPolicy: [pause('saveSuccess')] });
  state.tickets = [conflict, editor, backup];
  await care.tick();
  assert.match(turns.at(-1).prompt, /"target":"workflowCompletion"/);
  assert.equal(care.snapshot().a.backlog[0].title, editor.title);
  store.put('local_settings', { ...prior, productPolicy: [pause('saveSuccess'), pause('workflowCompletion')] });
  await care.tick();
  assert.match(turns.at(-1).prompt, /"target":null/);
  assert.deepEqual(
    care.snapshot().a.backlog.map(x => x.title),
    [backup.title]
  );
});

test('a trade-off across workflows revises the next roadmap without counting another release or displacing owner work', async t => {
  const { care, state, turns, launches, config, advance, restart, add, store } = fixture(t);
  const old = { ...stats(12, 8), days: 2 };
  state.site = live('a', old);
  state.tickets = [conflict];
  config({ roadmap: true, continuous: true });
  await care.tick();
  await restart().tick();
  add('b', 'a', 6);
  state.site = live('b', { ...stats(15, 5), days: 2 }, old);
  await restart().tick();
  const first = care.snapshot().b;
  assert.equal(first.productTrials.length, 1);
  assert.equal(first.productTrials[0].reliable, true);
  assert.equal(first.productTrials[0].guardrail, null);
  assert.equal(first.productOutcome.changePp, 15);
  const editor = succeeded => ({
    attempts: 20,
    succeeded,
    days: 2,
    cancelled: 20 - succeeded,
    friction: 20 - succeeded,
    views: 8,
    features: { create: 0, edit: 8, search: 0, filter: 0, refresh: 0, inspect: 0 }
  });
  const journey = {
    metric: 'workflowCompletion',
    previousHash: 'a-hash',
    current: editor(10),
    previous: editor(18)
  };
  state.tickets = [sort];
  state.site.journey = { ...journey, previousHash: 'other-hash' };
  advance(0.25);
  await restart().tick();
  assert.deepEqual(care.snapshot().b.productTrials, first.productTrials);
  state.site.journey = journey;
  advance(0.25);
  await restart().tick();
  const adjusted = care.snapshot().b;
  assert.equal(adjusted.productTrials.length, 1);
  assert.equal(adjusted.productHistory.length, 1);
  assert.equal(adjusted.productTrials[0].guardrail, 'workflowCompletion');
  assert.equal(adjusted.productPolicy[0].action, 'rethink');
  assert.doesNotMatch(JSON.stringify(adjusted.productTrials), /a-hash|b-hash|baselineSuccess|delivery|checks/);
  const persisted = store.get('local_settings', 'goal-care:a');
  assert.equal(portableRoadmap(persisted).productTrials, undefined);
  assert.deepEqual(portableRoadmap(persisted).productPolicy, adjusted.productPolicy);
  advance(0.5);
  await restart().tick();
  assert.equal(care.snapshot().b.backlog[0].title, sort.title);
  const planned = care.snapshot().b.backlog[0].id;
  state.tickets = [
    conflict,
    {
      title: 'Correct invalid fields',
      requirements: 'Keep drafts in the editor.',
      acceptance: 'Highlight missing fields in the editor.'
    }
  ];
  advance(6);
  await restart().tick();
  const updated = care.snapshot().b;
  assert.equal(updated.backlog[0].target, 'workflowCompletion');
  assert.equal(updated.backlog[1].id, planned);
  const prompt = turns.at(-1).prompt;
  assert.match(prompt, /"guardrail":"workflowCompletion"/);
  assert.doesNotMatch(prompt, /baselineAttempts|baselineSuccess|a-hash|b-hash/);
  // A stale comparison cannot outrank fresh save conflicts at dispatch.
  state.site.journey = { ...journey, previousHash: 'other-hash' };
  config({ projectId: 'b', brief: 'Show timelines' });
  await restart().tick();
  assert.ok(care.snapshot().b.roadmapArchive.some(a => a.status === 'retired' && a.title === 'Correct invalid fields'));
  assert.equal(launches.at(-1).goal, 'Show timelines');
});

test('renaming a failed experiment cannot reintroduce its acceptance through later plans after policy expiry', async t => {
  const { care, state, turns, config, advance, restart, add, store } = fixture(t);
  const old = { ...stats(12, 8), days: 2 };
  state.site = live('a', old);
  state.tickets = [conflict];
  config({ roadmap: true, continuous: true });
  await care.tick();
  await restart().tick();
  add('b', 'a', 6);
  state.site = live('b', { ...stats(10, 10), days: 2 }, old);
  await restart().tick();
  const recent = store.get('local_settings', 'goal-care:a').productTrials;
  assert.equal(recent[0].action, 'rethink');
  assert.match(recent[0].criteria, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(recent), /Show both versions/);
  const next = {
    ...conflict,
    title: 'Resolve a conflict with field choices',
    acceptance: 'Select individual values before saving.'
  };
  state.tickets = [
    { ...conflict, title: 'Compare drafts in a conflict', acceptance: 'SHOW both versions before saving!' },
    next
  ];
  advance(30);
  await restart().tick();
  const after = care.snapshot().b;
  assert.deepEqual(after.productPolicy, []);
  assert.deepEqual(
    after.backlog.map(entry => entry.title),
    [next.title]
  );
  assert.ok(!JSON.stringify(after).includes(recent[0].criteria));
  assert.ok(!turns.at(-1).prompt.includes(recent[0].criteria));
});

async function delayedDecline(t) {
  const f = fixture(t);
  const { config, state, restart, advance } = f;
  config({ roadmap: true, continuous: true });
  const report = succeeded => ({
    ...live('a', { ...stats(15, 5), days: 2 }),
    journey: {
      metric: 'workflowCompletion',
      current: {
        days: 2,
        views: 20,
        attempts: 20,
        succeeded,
        cancelled: 0,
        friction: 20 - succeeded,
        features: { create: 0, edit: 20, search: 0, filter: 0, refresh: 0, inspect: 0 }
      }
    }
  });
  state.tickets = [];
  state.site = report(20);
  for (const gap of [0, 1, 3]) {
    advance(gap);
    await restart().tick();
  }
  state.site = report(13);
  advance(3); // Day seven, the next dry-cycle turn is due on day eight.
  await restart().tick();
  assert.equal(restart().snapshot().a.productWatch[1].status, 'watching');
  advance();
  await restart().tick();
  assert.equal(f.turns.length, 4);
  advance(6); // Day fourteen, one day before the next retry.
  return { ...f, report };
}

test('two weeks of persistent editor decline advance one planning turn across restarts without repeating it', async t => {
  const { restart, store, turns, advance } = await delayedDecline(t);
  await restart().tick();
  assert.equal(turns.length, 5);
  assert.match(turns.at(-1).prompt, /"target":"workflowCompletion"/);
  assert.doesNotMatch(turns.at(-1).prompt, /baselineSuccess|baselineAt|productWatch/);
  const care = restart().snapshot().a;
  assert.equal(care.productWatch[1].status, 'declined');
  assert.equal(care.productTrials.length, 0);
  const saved = store.get('local_settings', 'goal-care:a');
  assert.equal(saved.productWatch.samples[1].reserved, true);
  assert.equal(portableRoadmap(saved).productWatch, undefined);
  for (let i = 0; i < 6; i++) {
    advance();
    await restart().tick();
  }
  assert.equal(turns.length, 5);
  advance();
  await restart().tick();
  assert.equal(turns.length, 6);
});

test('a sustained decline cannot displace owner work, bypass a daily reservation or commit a stale plan', async t => {
  for (const mode of ['owner', 'daily', 'stale', 'launch']) {
    const { state, config, restart, store, turns, launches, report } = await delayedDecline(t);
    state.tickets = [
      conflict,
      {
        title: 'Help resolve errors in the editor',
        requirements: 'Keep drafts on invalid input.',
        acceptance: 'Highlight missing required fields.'
      }
    ];
    if (mode === 'owner') config({ brief: 'Show timelines' });
    if (mode === 'daily') {
      const row = store.get('local_settings', 'goal-care:a');
      store.put('local_settings', { ...row, roadmapAt: new Date(Date.parse(row.roadmapAt) + 6 * day).toISOString() });
    }
    if (mode === 'stale')
      state.during = () => {
        state.site = report(20);
      };
    await restart().tick();
    if (mode === 'launch') {
      assert.equal(restart().snapshot().a.backlog[0].target, 'workflowCompletion');
      await restart().tick();
      assert.match(launches[0].goal, /error recovery/);
    } else {
      assert.equal(restart().snapshot().a.backlog.length, 0);
      assert.equal(turns.length, mode === 'stale' ? 5 : 4);
      if (mode === 'owner') assert.equal(launches[0].goal, 'Show timelines');
      else assert.equal(launches.length, 0);
    }
  }
});

test('a conflict comparison alone does not establish per-field reconciliation', () => {
  const hints = body => shippedSignals([['/editor.mjs', { body: Buffer.from(body) }]]);
  const compare = 'Save conflict. Compare your draft with latest. Private details';
  const proposal = {
    kind: 'feature',
    title: 'Resolve save conflicts',
    reason: 'Choose between draft and latest for every changed field.'
  };
  assert.equal(overlapsDelivery(proposal, hints(compare)), false);
  const existing = hints(compare + ' radio Apply selections to draft');
  assert.equal(
    existing.some(s => s.includes('Private details')),
    false
  );
  assert.equal(overlapsDelivery(proposal, existing), true);
  assert.equal(overlapsDelivery({ ...proposal, kind: 'owner' }, existing), false);
  assert.equal(overlapsDelivery({ ...proposal, title: 'Warn about stale data before editing' }, existing), false);
  assert.equal(
    overlapsDelivery({ ...proposal, reason: 'Keep a local draft after a connection loss.' }, existing),
    false
  );
});

const editorFix = {
  title: 'Help resolve errors in the editor',
  requirements: 'Keep drafts on invalid input.',
  acceptance: 'Highlight missing required fields.'
};
const alternativeFix = {
  title: 'Validate draft entries before submission',
  requirements: 'Show inline editor validation for invalid dates.',
  acceptance: 'Explain invalid dates before submitting the form.'
};

async function measuredDecline(t) {
  const f = await delayedDecline(t);
  const { state, restart, store, report, add, launches, advance } = f;
  state.tickets = [editorFix];
  await restart().tick();
  await restart().tick();
  assert.equal(launches.length, 1);
  assert.equal(store.get('local_settings', 'goal-care:a').assessment.protectedTrial, true);
  const editor = (succeeded, attempts = 20) => ({
    ...report(succeeded).journey.current,
    attempts,
    friction: attempts - succeeded,
    days: attempts === 5 ? 1 : 2
  });
  const result = (succeeded, attempts = 20) => ({
    ...live('b', { ...stats(12, 8), days: 2 }),
    journey: {
      metric: 'workflowCompletion',
      current: editor(succeeded, attempts),
      previous: editor(13),
      previousHash: 'a-hash'
    }
  });
  add('b', 'a', 6);
  state.site = result(5, 5);
  state.tickets = [conflict];
  await restart().tick();
  const after = restart().snapshot().b;
  assert.equal(after.productOutcome.status, 'improved');
  assert.equal(after.productTrials[0].reliable, false);
  assert.equal(after.renewAt, null);
  assert.equal(Date.parse(after.measurementUntil), Date.parse(after.checkedAt) + 7 * day);
  advance();
  await restart().tick();
  assert.equal(restart().snapshot().b.measurementUntil, after.measurementUntil);
  assert.equal(f.turns.length, 5);
  assert.equal(launches.length, 1);
  return { ...f, editor, result };
}

test('protect the sustained-decline trial through reversal, replan once and pause after a second mature miss', async t => {
  const { state, restart, store, turns, launches, advance, add, result, editor } = await measuredDecline(t);
  state.site = result(10);
  state.tickets = [conflict, { ...editorFix, title: 'Clearer validation for drafts' }, alternativeFix];
  advance();
  await restart().tick();
  const reverse = restart().snapshot().b;
  assert.equal(reverse.productTrials[0].reversal, true);
  assert.equal(reverse.productTrials[0].reliable, true);
  assert.equal(reverse.productPolicy[0].action, 'rethink');
  assert.equal(reverse.backlog.length, 0);
  assert.equal(turns.length, 5);
  assert.ok(reverse.measurementUntil);
  advance(5);
  await restart().tick();
  const plan = restart().snapshot().b;
  assert.equal(plan.measurementUntil, null);
  assert.equal(turns.length, 6);
  assert.match(turns.at(-1).prompt, /"target":"workflowCompletion"/);
  assert.doesNotMatch(turns.at(-1).prompt, /protectedTrial|measurementUntil|a-hash|b-hash/);
  assert.deepEqual(
    plan.backlog.map(x => x.title),
    [alternativeFix.title]
  );
  state.nextProject = 'c';
  await restart().tick();
  assert.equal(launches.length, 2);
  const reserved = store.get('local_settings', 'goal-care:a');
  assert.equal(reserved.assessment.alternative, true);
  assert.equal(reserved.assessment.protectedTrial, true);
  assert.doesNotMatch(JSON.stringify(portableRoadmap(reserved)), /protectedTrial|measurementUntil/);
  add('c', 'b', 7);
  state.site = {
    ...live('c', stats(10, 0)),
    journey: { metric: 'workflowCompletion', previousHash: 'b-hash', previous: editor(10), current: editor(10) }
  };
  await restart().tick();
  assert.equal(restart().snapshot().c.productPolicy[0].action, 'cooldown');
  assert.ok(restart().snapshot().c.measurementUntil);
  state.tickets = [alternativeFix, sort];
  advance(7);
  await restart().tick();
  assert.deepEqual(
    restart()
      .snapshot()
      .c.backlog.map(x => x.title),
    [sort.title]
  );
  assert.equal(turns.length, 7);
  assert.equal(launches.length, 2);
});

test('retire a queued alternative on recovery or rotated evidence despite continuing friction', async t => {
  for (const mode of ['recovered', 'predecessor', 'shrinking']) {
    const { state, restart, advance, result, launches } = await measuredDecline(t);
    state.site = result(10);
    advance();
    await restart().tick();
    state.tickets = [alternativeFix];
    advance(5);
    await restart().tick();
    assert.equal(restart().snapshot().b.backlog[0].target, 'workflowCompletion');
    // 30/40 is up ten points on 13/20, but 25% still encounter friction.
    if (mode === 'recovered') state.site = result(30, 40);
    if (mode === 'predecessor') state.site.journey.previousHash = 'different';
    if (mode === 'shrinking') state.site = result(8, 18);
    await restart().tick();
    assert.equal(launches.length, 1);
    const after = restart().snapshot().b;
    assert.equal(after.backlog.length, 0);
    assert.ok(after.roadmapArchive.some(a => a.title === alternativeFix.title && a.status === 'retired'));
  }
});

test('protected comparisons defer discretionary architecture while preserving explicit requests', async t => {
  const { state, restart, advance, launches } = await measuredDecline(t);
  state.architecture = opportunity;
  advance();
  await restart().tick();
  assert.equal(launches.length, 1);
  restart().configure({ projectId: 'b', enabled: true, brief: 'Show timelines' });
  await restart().tick();
  assert.equal(launches.length, 2);
  assert.equal(launches.at(-1).goal, 'Show timelines');
});

test('targeted proposals stay tied to the exact release despite a similar problem on its replacement', async t => {
  for (const mode of ['owner', 'new-run', 'new-hash']) {
    const { state, config, care, restart, launches, add, store } = fixture(t);
    state.site = live('a', stats(5, 5));
    state.tickets = [conflict];
    config({ roadmap: true, continuous: true });
    await care.tick();
    const [item] = store.get('local_settings', 'goal-care:a').backlog;
    assert.equal(item.targetScope.runId, 'a-run');
    assert.equal(portableFeature(item).targetScope, undefined);
    assert.equal(care.snapshot().a.backlog[0].targetScope, undefined);
    if (mode === 'owner') {
      config({ brief: 'Show timelines' });
      await restart().tick();
      add('b', 'a', 6);
      state.site = live('b', stats(5, 5));
    } else {
      const mission = store.get('local_settings', 'autopilot:a');
      if (mode === 'new-run') mission.runId = state.site.runId = 'replacement';
      else mission.delivery.hash = state.site.hash = 'different';
      store.put('local_settings', mission);
    }
    await restart().tick();
    const result = restart().snapshot()[state.site.id];
    assert.equal(result.backlog.length, 0);
    assert.ok(result.roadmapArchive.some(a => a.title === conflict.title && a.status === 'retired'));
    assert.deepEqual(
      launches.map(x => x.goal),
      mode === 'owner' ? ['Show timelines'] : []
    );
  }
});

test('a same-tree replacement cannot revise a protected observation or extend the hold', async t => {
  const { state, restart, store, result, advance } = await measuredDecline(t);
  const old = restart().snapshot().b;
  const mission = store.get('local_settings', 'autopilot:b');
  state.site = result(10);
  mission.runId = state.site.runId = 'replacement';
  store.put('local_settings', mission);
  advance();
  await restart().tick();
  const after = restart().snapshot().b;
  assert.equal(after.measurementUntil, null);
  assert.deepEqual(after.productTrials, old.productTrials);
  assert.deepEqual(after.productOutcome, old.productOutcome);
});
