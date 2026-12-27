import { familyRequest } from '../lib/goal-membership.mjs';
import { portfolioRequest, portfolio } from '../lib/goal-portfolio.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { journeyMeasures } from '../lib/goal-backlog.mjs';
import { createGoalCare } from '../lib/goal-care.mjs';

function fixture() {
  const rows = { projects: new Map(), local_settings: new Map(), queue: new Map(), runs: new Map() };
  const store = {
    get: (table, id) => rows[table].get(id),
    where: (table, k, v) => [...rows[table].values()].filter(r => r[k] === v),
    all: table => [...rows[table].values()],
    put: (table, row) => rows[table].set(row.id, structuredClone(row))
  };
  let time = Date.now();
  const launches = [];
  const state = { result: 'passed', paused: false, active: false, replays: 0, sites: new Map(), beforeCommit: null };
  function add(id, previousProjectId = null, changes = {}) {
    store.put('projects', {
      id,
      name: 'Sample',
      goalSelfHosted: true,
      workspace: 'personal',
      goalProject: true,
      goalApi: true,
      goalPersistent: true,
      goalWeb: true,
      previousProjectId,
      initialTree: previousProjectId + '-hash',
      ...changes
    });
    store.put('local_settings', {
      id: 'autopilot:' + id,
      status: 'finished',
      projectId: id,
      runId: id + '-run',
      delivery: { hash: id + '-hash' }
    });
  }
  add('a');
  const restart = () =>
    createGoalCare(
      { store, hasActive: () => state.active, queue: { preferences: () => ({ paused: state.paused }) } },
      {
        clock: () => time,
        readSites: () => state.sites,
        replay: async () => {
          state.replays++;
          return state.result;
        },
        launch: async (app, input, commit) => {
          state.beforeCommit?.();
          commit(state.nextId ?? 'pending');
          launches.push(input);
        }
      }
    );
  const engine = restart();
  const config = (input = {}) => engine.configure({ projectId: 'a', enabled: true, ...input });
  return { rows, add, launches, state, restart, engine, config, advance: ms => (time += ms) };
}
const day = 86400000;
test('maintenance is opt-in, pause survives restart and the verified lineage shares one daily reservation', async () => {
  const { config, launches, state, engine, restart, add, advance } = fixture();
  await engine.tick();
  assert.equal(state.replays, 0);
  config({ brief: '  Add a filter. ' });
  assert.throws(() => config({ brief: 'Replace it.' }), /queued/);
  config({ enabled: false });
  await restart().tick();
  assert.equal(launches.length, 0);
  config();
  state.paused = true;
  await engine.tick();
  state.paused = false;
  state.active = true;
  await engine.tick();
  state.active = false;
  assert.equal(launches.length, 0);
  await Promise.all([engine.tick(), engine.tick()]);
  assert.equal(launches.length, 1);
  assert.deepEqual(launches[0], {
    workspace: 'personal',
    product: 'self-hosted',
    name: 'Sample · Improvement',
    previousProjectId: 'a',
    goal: 'Add a filter.',
    [familyRequest]: 'a',
    [portfolioRequest]: launches[0][portfolioRequest],
    maxTokens: 2000000,
    maxMinutes: 20
  });
  add('pending', 'a');
  assert.equal(engine.snapshot().pending.remaining, 0);
  assert.equal(engine.snapshot().pending.status, 'delivered');
  assert.throws(() => config(), /latest/);
  config({ projectId: 'pending', brief: 'Improve search.' });
  await restart().tick();
  assert.equal(launches.length, 1);
  advance(day);
  await restart().tick();
  assert.equal(launches.length, 2);
  assert.equal(launches[1].previousProjectId, 'pending');
});
test('same browser step twice starts just one targeted repair even across restarts', async () => {
  const { config, engine, restart, advance, state, launches } = fixture();
  config();
  state.result = 'desktop step 4';
  await engine.tick();
  assert.equal(engine.snapshot().a.status, 'suspect');
  await restart().tick();
  assert.equal(state.replays, 1);
  state.result = 'mobile step 2';
  advance(61000);
  await restart().tick();
  assert.equal(launches.length, 0);
  advance(61000);
  await engine.tick();
  assert.equal(launches.length, 1);
  assert.match(launches[0].goal, /mobile step 2/);
  for (let i = 0; i < 4; i++) {
    advance(day);
    await restart().tick();
  }
  assert.equal(launches.length, 1);
});
test('a late pause or changed release cancels the planned launch', async () => {
  const { config, engine, launches, state, add } = fixture();
  config({ brief: 'Improve search' });
  state.beforeCommit = () => config({ enabled: false });
  await engine.tick();
  assert.equal(launches.length, 0);
  assert.equal(engine.snapshot().a.status, 'paused');
  config();
  state.beforeCommit = () => add('b', 'a');
  await engine.tick();
  assert.equal(launches.length, 0);
  assert.equal(engine.snapshot().b.remaining, 1);
});
test('ambiguous, altered, restored, deleted or work-space sources never silently inherit care', async () => {
  for (const delta of [
    { initialTree: 'other' },
    { restoredAt: 'x' },
    { deletedAt: 'x' },
    { workspace: 'work' },
    { goalCloud: true }
  ]) {
    const { config, engine, add, launches } = fixture();
    add('b', 'a', delta);
    assert.throws(() => config({ projectId: 'b' }), /latest/);
    await engine.tick();
    assert.equal(launches.length, 0);
  }
  const { config, engine, add } = fixture();
  config();
  add('b', 'a');
  add('c', 'a');
  assert.deepEqual(engine.snapshot(), {});
});
test('only a matching confirmed release incident can start an unattended production repair', async () => {
  const { config, engine, state, launches, advance } = fixture();
  const site = { id: 'a', runId: 'a-run', hash: 'a-hash' };
  config();
  await engine.tick();
  assert.equal(engine.snapshot().a.status, 'healthy');
  for (const status of ['unavailable', 'suspect', 'blocked']) {
    state.sites.set('a', { ...site, status });
    await engine.tick();
    assert.equal(engine.snapshot().a.status, status);
  }
  state.sites.set('a', { ...site, status: 'rolled_back', hash: 'stale' });
  await engine.tick();
  assert.equal(launches.length, 0);
  state.sites.set('a', { ...site, status: 'rolled_back' });
  await engine.tick();
  assert.equal(launches.length, 1);
  assert.match(launches[0].goal, /reverted/);
  advance(day * 2);
  await engine.tick();
  assert.equal(launches.length, 1);
});
test('browser environment errors do not spend a repair and stale worker output never becomes a prompt', async () => {
  const { config, state, engine, launches, advance } = fixture();
  config();
  state.result = 'unknown page error';
  for (let i = 0; i < 3; i++) {
    await engine.tick();
    advance(day);
  }
  assert.equal(launches.length, 0);
  assert.equal(engine.snapshot().a.status, 'unavailable');
});
const siteFor = (id, status, phase = null) => ({ id, hash: id + '-hash', runId: id + '-run', status, phase });

test('one production reservation survives a spent improvement budget and a repair waits for a verified redeploy', async () => {
  const { config, launches, engine, restart, state, advance, add } = fixture();
  config({ brief: 'First change' });
  config({ brief: 'Second change', append: true });
  await engine.tick();
  add('pending', 'a');
  state.nextId = 'repair';
  state.sites.set('a', siteFor('pending', 'rolled_back', 'incident'));
  await restart().tick();
  assert.equal(launches.length, 2);
  assert.match(launches[1].goal, /signed-out startup.*401/);
  const first = engine.snapshot().pending;
  assert.equal(first.incidentRemaining, 0);
  assert.equal(first.remaining, 0);
  assert.equal(first.briefCount, 1);
  add('repair', 'pending');
  await restart().tick();
  assert.equal(engine.snapshot().repair.recoveryPhase, 'verifying');
  assert.equal(engine.snapshot().repair.status, 'waiting');
  state.sites.clear();
  advance(day);
  await engine.tick();
  assert.equal(launches.length, 2);
  for (const [status, phase] of [
    ['blocked', 'held'],
    ['waiting', 'verifying'],
    ['healthy', 'verifying']
  ]) {
    state.sites.set('a', siteFor('repair', status, phase));
    await restart().tick();
    assert.equal(launches.length, 2);
    assert.equal(engine.snapshot().repair.recoveryPhase, phase);
  }
  state.sites.set('a', siteFor('repair', 'healthy', 'resolved'));
  state.nextId = 'final';
  await restart().tick();
  assert.equal(launches.length, 3);
  assert.equal(launches.at(-1).previousProjectId, 'repair');
  assert.equal(launches.at(-1).goal, 'Second change');
  assert.equal(engine.snapshot().repair.recoveryPhase, 'resolved');
  assert.ok(engine.snapshot().repair.history.some(e => e.detail.includes('two healthy checks')));
});
test('a late incident preempts an owner request, and the same family never receives a second daily incident reservation', async () => {
  const { config, engine, restart, state, launches, add } = fixture();
  config({ brief: 'pending user request' });
  state.beforeCommit = () => state.sites.set('a', siteFor('a', 'rolled_back', 'incident'));
  await engine.tick();
  assert.equal(launches.length, 0);
  assert.equal(engine.snapshot().a.briefCount, 1);
  await restart().tick();
  assert.equal(launches.length, 1);
  assert.equal(engine.snapshot().a.remaining, 1);
  assert.equal(engine.snapshot().a.incidentRemaining, 0);
  add('pending', 'a');
  state.sites.set('a', siteFor('pending', 'rolled_back', 'incident'));
  await restart().tick();
  assert.equal(launches.length, 1);
  assert.equal(engine.snapshot().pending.briefCount, 1);
  assert.equal(engine.snapshot().pending.status, 'rolled_back');
});

test('private FIFO requests migrate, deduplicate, survive pause and can only be removed by current item ID', async () => {
  const { config, rows, restart, engine, launches } = fixture();
  rows.local_settings.set('goal-care:a', {
    id: 'goal-care:a',
    enabled: true,
    briefFor: 'a',
    brief: 'private request',
    generation: 2
  });
  assert.throws(() => config({ append: true, brief: 'PRIVATE   request  ' }), /queued/);
  for (let i = 1; i <= 4; i++) config({ append: true, brief: 'Request ' + i });
  assert.throws(() => config({ append: true, brief: 'overflow' }), /full/);
  config({ enabled: false });
  const queue = restart().snapshot().a;
  assert.equal(queue.briefCount, 5);
  assert.equal(queue.backlog.length, 5);
  assert.doesNotMatch(JSON.stringify(queue), /private request|Request 1/);
  const dismiss = queue.backlog[1].id;
  assert.throws(() => config({ dismiss, brief: 'anything' }));
  config({ dismiss });
  assert.throws(() => config({ dismiss }), /no longer/);
  assert.equal(engine.snapshot().a.briefCount, 4);
  await restart().tick();
  assert.equal(launches[0].goal, 'private request');
  assert.equal(engine.snapshot().a.briefCount, 3);
});
test('multiple sampled steps rank ahead of quality evidence, retain no raw values and retire permanently on dismissal', async () => {
  const { config, engine, restart, advance, state, launches } = fixture();
  const measures = journeyMeasures(
    [{ action: 'text', value: 'PRIVATE' }, { action: 'reload' }],
    [
      {
        layout: [
          { step: 1, overflow: 3 },
          { step: 2, overflow: 2 },
          { step: 2, overflow: 8 }
        ]
      }
    ]
  );
  assert.deepEqual(measures, { overflow: 2, measured: false, reloadVerified: false, unverifiedReload: true });
  state.result = { status: 'passed', measures };
  config({ brief: 'requested first' });
  await engine.tick();
  assert.equal(launches[0].goal, 'requested first');
  const { backlog } = restart().snapshot().a;
  assert.match(backlog[0].title, /overflow/);
  assert.match(backlog[1].title, /reload/);
  assert.doesNotMatch(JSON.stringify(backlog), /PRIVATE/);
  config({ dismiss: backlog[0].id });
  await restart().tick();
  assert.equal(engine.snapshot().a.backlog[0].id, backlog[1].id);
  advance(day);
  await restart().tick();
  assert.match(launches[1].goal, /after the final reload/);
  advance(day);
  await restart().tick();
  assert.equal(launches.length, 2);
});
function evidence(rows, category) {
  const mission = rows.local_settings.get('autopilot:a');
  mission.delivery.receipts = [{ ticketId: 'ticket', revision: 1, checksRunId: 'check', reviewRunId: 'review' }];
  mission.delivery.tests = { count: 11 };
  const common = { projectId: 'a', missionId: mission.runId, ticketId: 'ticket' };
  const job = { ...common, id: 'job', status: 'completed', runIds: ['one', 'two', 'check', 'review'], goalReplans: [] };
  for (const id of ['one', 'two']) {
    const broken =
      category === 'review'
        ? { type: 'review', status: 'succeeded', review: { verdict: 'changes_requested', reason: 'PRIVATE' } }
        : {
            type: 'verification',
            status: 'failed',
            postBuild: true,
            report: {
              passed: false,
              checks: [
                category === 'tests'
                  ? { kind: 'test', exitCode: 1, passed: false }
                  : { kind: 'browser-ui', passed: false, checks: [{ passed: false, name: 'PRIVATE' }] }
              ]
            }
          };
    job.goalReplans.push({
      revision: 1,
      runId: id,
      phaseId: 'phase',
      trigger: category === 'review' ? 'review' : 'checks'
    });
    rows.runs.set(id, { ...common, ...broken, id, revision: 1, phaseId: 'phase', queueId: 'job' });
  }
  rows.queue.set('job', job);
}
test('only recurring failures for delivered revisions launch bounded product work with measured follow-up', async () => {
  for (const category of ['review', 'browser', 'tests']) {
    const { config, rows, launches, engine, add, restart, advance } = fixture();
    evidence(rows, category);
    config();
    await engine.tick();
    assert.equal(launches.length, 1);
    assert.doesNotMatch(launches[0].goal, /PRIVATE/);
    assert.match(launches[0].goal, /offline/);
    add('pending', 'a');
    rows.local_settings.get('autopilot:pending').delivery.tests = { count: category === 'review' ? 11 : 12 };
    advance(day);
    await restart().tick();
    assert.equal(launches.length, 1);
    const event = engine.snapshot().pending.history.find(e => e.detail.includes('Improvement target'));
    assert.match(event.detail, category === 'review' ? /unconfirmed/ : /verified/);
  }
});

test('missing, stale and duplicate evidence, setup errors and unrelated runs never generate improvements', async () => {
  for (const change of [
    rows => (rows.runs.get('two').queueId = 'other'),
    rows => (rows.runs.get('two').missionId = 'other'),
    rows => rows.runs.delete('two'),
    rows => (rows.queue.get('job').goalReplans.at(-1).runId = 'one'),
    rows => (rows.queue.get('job').goalReplans.at(-1).revision = 2),
    rows => (rows.runs.get('two').report.checks[0].spawnFailure = 'TEMP'),
    rows => (rows.queue.get('job').status = 'paused')
  ]) {
    const { config, rows, engine, launches } = fixture();
    evidence(rows, 'tests');
    change(rows);
    config();
    await engine.tick();
    assert.equal(launches.length, 0);
    assert.equal(engine.snapshot().a.status, 'healthy');
  }
});
test('a queued quality item survives a managed successor and starts exactly when the rolling allowance renews', async () => {
  const { config, rows, launches, engine, add, restart, advance, state } = fixture();
  evidence(rows, 'browser');
  config({ brief: 'First change' });
  await engine.tick();
  assert.equal(launches[0].goal, 'First change');
  const item = engine.snapshot().a.backlog[0];
  add('pending', 'a');
  advance(day - 60000);
  await restart().tick();
  assert.equal(engine.snapshot().pending.backlog[0].id, item.id);
  assert.equal(launches.length, 1);
  state.nextId = 'next';
  advance(60000);
  await restart().tick();
  assert.equal(launches.length, 2);
  assert.match(launches[1].goal, /mounted offline regression/);
});

test('portfolio shares shrink with demand and retain earlier or paused reservations for a full rolling day', () => {
  const now = Date.now(),
    at = new Date(now).toISOString();
  const rows = Array.from({ length: 5 }, (_, i) => ({ state: { id: 'goal-care:' + i, enabled: true } }));
  const empty = portfolio([], rows, now, 8);
  assert.deepEqual(empty.allocation(rows[0]), { workers: 2, maxTokens: 1500000, status: 'eligible' });
  const historic = [
    ...rows.slice(0, 3).map(({ state }) => ({ ...state, enabled: false, startedAt: at })),
    { id: 'goal-care:4', handedOff: 'host', incidentAt: at }
  ];
  const held = portfolio(historic, rows, now, 8);
  assert.equal(held.summary.remaining, 0);
  assert.equal(held.allocation(rows[4]).status, 'waiting');
  assert.deepEqual(held.allocation(rows[4], true), { workers: 8, maxTokens: 2000000, status: 'eligible' });
  assert.equal(held.summary.incidentRemaining, 1);
  assert.equal(portfolio(historic, rows, now + day, 8).summary.remaining, 4);
});

test('restart rotates maintenance to the oldest unserved project and preserves emergency capacity', async () => {
  const { add, config, engine, restart, launches, advance, state } = fixture();
  for (const projectId of ['a', 'b', 'c', 'd', 'e']) {
    if (projectId !== 'a') add(projectId);
    config({ projectId, brief: 'Add a control' });
  }
  for (let i = 0; i < 5; i++) await restart().tick();
  assert.deepEqual(
    launches.map(x => x.previousProjectId),
    ['a', 'b', 'c', 'd']
  );
  assert.ok(launches.every(x => x.maxTokens === 1500000 && x[portfolioRequest] >= 1));
  assert.equal(engine.portfolio().remaining, 0);
  assert.equal(engine.snapshot().e.briefCount, 1);
  state.sites.set('c', siteFor('c', 'rolled_back', 'incident'));
  await restart().tick();
  assert.equal(launches.at(-1).previousProjectId, 'c');
  assert.equal(engine.portfolio().incidentRemaining, 1);
  advance(day);
  state.sites.clear();
  for (const projectId of ['a', 'b', 'c', 'd']) config({ projectId, brief: 'Another improvement' });
  await restart().tick();
  await restart().tick();
  assert.equal(launches.at(-1).previousProjectId, 'e');
});

test('portfolio rechecks the grant at the commit boundary without consuming a waiting brief', async () => {
  const { rows, engine, state, config, launches } = fixture();
  config({ brief: 'Keep this request' });
  state.beforeCommit = () => {
    for (let i = 0; i < 3; i++) {
      const id = 'goal-care:older' + i;
      rows.local_settings.set(id, { id, startedAt: new Date().toISOString() });
    }
  };
  await engine.tick();
  assert.equal(launches.length, 0);
  assert.equal(engine.snapshot().a.briefCount, 1);
  assert.equal(engine.snapshot().a.remaining, 1);
});
