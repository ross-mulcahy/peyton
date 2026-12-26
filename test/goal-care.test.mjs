import test from 'node:test';
import assert from 'node:assert/strict';
import { createGoalCare } from '../lib/goal-care.mjs';

function fixture() {
  const rows = { projects: new Map(), local_settings: new Map() };
  const store = {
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
          commit('pending');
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
