import { portfolioBusy } from '../lib/goal-portfolio.mjs';
import { managedFamily } from '../lib/goal-membership.mjs';
import test from 'node:test';
import os from 'node:os';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { temporaryWorkspace } from './temporary-workspace.mjs';
import { goalRoadmap } from '../lib/goal-roadmap.mjs';
import { createStore } from '../lib/store.mjs';
import { createQueue, queueBlockers } from '../lib/queue.mjs';
import { checkGoalPlan, goalDependencies, goalDraft } from '../lib/goal-plan.mjs';
import {
  allowGoalOverlap,
  allowPortfolioScope,
  canShareCoordinator,
  goalTestFloor,
  goalTurnBudget,
  matchesGoalTicket,
  goalWorkerCapacity
} from '../lib/goal-schedule.mjs';

function machine(t, cores = 5) {
  const readings = { cores, total: 32, available: 16 };
  t.mock.method(os, 'availableParallelism', () => readings.cores);
  t.mock.method(os, 'totalmem', () => readings.total * 2 ** 30);
  t.mock.method(process, 'availableMemory', () => readings.available * 2 ** 30);
  return readings;
}

const project = {
  id: 'p',
  workspace: 'personal',
  autonomy: 'L3',
  isolation: 'ticket',
  path: '/original',
  brief: 'Make a calculator',
  folderAccess: { mode: 'read-write', path: '/original' },
  testProfile: { enabled: true },
  goalProject: true
};
const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'final'];
const mission = {
  id: 'autopilot:p',
  projectId: 'p',
  level: 'L3',
  runId: 'm',
  status: 'running',
  ticketIds: ids,
  limits: { localWorkers: true, subscriptionOnly: true, maxTokens: 400000, maxMinutes: 60 },
  goalRunId: 'scope',
  startedAt: new Date().toISOString()
};
const draft = (id, dependsOn) => ({
  title: 'Build ' + id,
  requirements: 'Implement module ' + id,
  acceptance: 'AC1: Handle input ' + id,
  riskFirst: '',
  dependsOn,
  concurrent: id === 'c' ? { paths: ['c.js', 'c.test.js'] } : null,
  parallel: null
});
const drafts = [[], [], [], [], [], [], [2], [7], [1, 3, 4, 5, 6, 8]].map((deps, i) => draft(ids[i], deps));
const plan = {
  id: 'scope',
  type: 'scope',
  status: 'succeeded',
  imported: true,
  projectId: 'p',
  provider: 'codex',
  context: { project },
  importedTicketIds: ids,
  result: checkGoalPlan({ tickets: drafts }, project)
};
const tickets = drafts.map((d, i) => ({
  ...goalDraft(d, i === ids.length - 1, project),
  id: ids[i],
  projectId: 'p',
  workspace: 'personal',
  revision: 1,
  status: 'ready',
  provider: 'codex',
  goalRunId: 'scope',
  goalFinal: i === ids.length - 1,
  dependencies: goalDependencies(drafts, ids, i),
  questions: [],
  phases: [{ name: 'Build', id: 'phase', status: 'pending' }]
}));

test('a single worker starts on the longest ready chain of a saved goal', async t => {
  const { dir, cleanup } = await temporaryWorkspace(t, 'peyton-goal-priority-');
  const store = createStore(dir);
  cleanup.defer(() => store.close());
  store.put('projects', project);
  store.put('local_settings', { ...mission, roadmap: goalRoadmap(tickets) });
  store.put('runs', plan);
  const started = [];
  const queue = createQueue({
    store,
    canRun: () => !started.length,
    notify: () => {},
    quote: async () => assert.fail(),
    startRun: async input => {
      started.push(input.ticketId);
      return { id: 'run-' + input.ticketId };
    }
  });
  cleanup.defer(() => queue.close());
  for (const ticket of tickets) {
    store.put('tickets', ticket);
    store.put('queue', { ...queue.enqueue({ ticketId: ticket.id }), missionId: 'm' });
  }
  await t.waitFor(() => assert.deepEqual(started, ['b']));
});

test('queue fills four isolated slots, including a replacement when a sibling settles during launch', async t => {
  const readings = machine(t);
  const { dir, cleanup } = await temporaryWorkspace(t, 'peyton-goal-pool-');
  const store = createStore(dir);
  cleanup.defer(() => store.close());
  store.put('projects', project);
  store.put('local_settings', mission);
  store.put('runs', plan);
  const app = { store, active: new Map(), autopilot: { status: () => mission } };
  const started = [];
  const finish = id => {
    const ticket = store.get('tickets', id);
    ticket.status = 'review';
    ticket.phases[0].status = 'completed';
    store.put('tickets', ticket);
    const run = { ...store.get('runs', 'run-' + id), status: 'succeeded' };
    app.active.delete(run.id);
    store.put('runs', run);
    queue.onRunFinished(run);
  };
  const queue = createQueue({
    store,
    canRun: job => !app.active.size || allowGoalOverlap(app, job.ticketId, job.id),
    notify: () => {},
    quote: async () => assert.fail(),
    startRun: async input => {
      const id = input.ticketId;
      const tokenAllowance = goalTurnBudget(mission, store.all('runs'), store.get('tickets', id), input.type, app);
      started.push(id);
      if (started.length === 4) {
        finish('a');
        await setImmediate();
      }
      const run = {
        ...input,
        id: 'run-' + id,
        projectId: 'p',
        missionId: 'm',
        status: 'running',
        tokenAllowance,
        startedAt: mission.startedAt
      };
      app.active.set(run.id, true);
      store.put('runs', run);
      return run;
    }
  });
  app.queue = queue;
  cleanup.defer(() => queue.close());
  for (const ticket of tickets) {
    store.put('tickets', ticket);
    store.put('queue', { ...queue.enqueue({ ticketId: ticket.id }), missionId: 'm' });
  }
  await t.waitFor(() =>
    assert.equal(started.length, 5, JSON.stringify(queue.list().map(j => [j.ticketId, j.status, j.reason])))
  );
  await setImmediate();
  assert.deepEqual(started, ['a', 'b', 'c', 'd', 'e']);
  assert.equal(app.active.size, 4);
  const canLaunch = id => allowGoalOverlap(app, id, queue.current(id).id);
  assert.equal(canLaunch('f'), false);
  finish('e');
  readings.available = 1;
  assert.equal(canLaunch('f'), false);
  await setImmediate();
  assert.equal(app.active.size, 3);
  assert.equal(queue.goalDemand(mission), 1);
  readings.available = 16;
  assert.equal(canLaunch('f'), true);
  assert.equal(canLaunch('g'), false);
  assert.equal(canLaunch('h'), false);
  const r = store.get('runs', 'run-d');
  for (const patch of [
    { missionId: 'foreign' },
    { projectId: 'other' },
    { type: 'scope' },
    { provider: 'deepseek' },
    { tokenAllowance: 200000 },
    { tokenAllowance: undefined },
    { ticketId: 'b' }
  ]) {
    store.put('runs', { ...r, ...patch });
    assert.equal(canLaunch('f'), false);
  }
  store.put('runs', r);
  const sibling = queue.current('c');
  store.put('queue', { ...sibling, pauseRequested: true });
  assert.equal(canLaunch('f'), false);
  store.put('queue', sibling);
  assert.equal(matchesGoalTicket(plan, project, { ...tickets[5], goalGraph: false }, 5), false);
  assert.equal(matchesGoalTicket(plan, project, { ...tickets[5], dependencies: ['a'] }, 5), false);
  queue.kick();
  await t.waitFor(() => assert.equal(started.length, 6));
  assert.equal(app.active.size, 4);
});

test('each worker holds only its unspent share, including streamed usage and unequal allocations', t => {
  machine(t);
  const launches = [];
  for (const ticket of tickets.slice(0, 4)) {
    const tokenAllowance = goalTurnBudget(mission, launches, ticket, 'execute');
    assert.equal(tokenAllowance, 100000);
    launches.push({
      id: ticket.id,
      ticketId: ticket.id,
      startedAt: mission.startedAt,
      missionId: 'm',
      status: 'running',
      type: 'execute',
      tokenAllowance,
      usage: { inputTokens: 35000, cachedInputTokens: 30000, outputTokens: 5000 }
    });
  }
  const next = () => goalTurnBudget(mission, launches, tickets[4], 'review');
  assert.throws(next, /unreserved/);
  launches[0].status = 'succeeded';
  assert.equal(next(), 60000);
  launches[1].tokenAllowance = 120000;
  assert.equal(next(), 40000);
  launches[2].tokenAllowance = undefined;
  assert.throws(next, /reservation/);
  launches[2].type = 'verification';
  delete launches[2].usage;
  assert.equal(next(), 70000);
  for (const run of launches) run.status = 'succeeded';
  assert.equal(goalTurnBudget(mission, launches, tickets.at(-1), 'execute'), 280000);
  assert.equal(goalTurnBudget(mission, [], { concurrent: {} }, 'execute'), 200000);
  assert.equal(goalTurnBudget(mission, [], {}, 'execute'), 400000);
});

test('capacity follows CPU and memory headroom, with a serial fallback for unreliable readings', t => {
  const readings = machine(t, 64);
  readings.total = 64;
  readings.available = 32;
  assert.equal(goalWorkerCapacity(), 16);
  readings.total = 10;
  assert.equal(goalWorkerCapacity(), 5);
  readings.cores = 4;
  assert.equal(goalWorkerCapacity(), 3);
  readings.available = 3;
  assert.equal(goalWorkerCapacity(), 2);
  for (const available of [0, 1, NaN, Infinity, -1]) {
    readings.available = available;
    assert.equal(goalWorkerCapacity(), 1);
  }
});

test('only ready tickets share unreserved capacity and pressure during launch waits instead of failing', t => {
  const readings = machine(t, 16);
  let demand = 2;
  const app = { active: new Map(), queue: { goalDemand: () => demand } };
  const allowance = (remaining, runs = []) =>
    goalTurnBudget(
      { ...mission, budget: { spent: mission.limits.maxTokens - remaining } },
      runs,
      tickets[0],
      'execute',
      app
    );
  assert.equal(allowance(400000), 200000);
  demand = 16;
  assert.equal(allowance(400000), 33333);
  assert.equal(allowance(99999), 33333);
  assert.equal(allowance(1), 1);
  demand = 1;
  assert.equal(allowance(400000), 400000);
  const peer = { status: 'running', missionId: 'm', type: 'execute', ticketId: 'b', tokenAllowance: 370000 };
  app.active.set('peer', true);
  assert.throws(() => allowance(400000, [peer]), { code: 'PEYTON_WORK_BUSY' });
  peer.tokenAllowance = 200000;
  readings.available = 1;
  assert.throws(() => allowance(400000, [peer]), { code: 'PEYTON_WORK_BUSY' });
  assert.throws(() => goalTurnBudget(mission, [peer], tickets[0], 'verification', app), { code: 'PEYTON_WORK_BUSY' });
  readings.available = 16;
  assert.equal(allowance(400000, [peer]), 200000);
});

test('multi-way joins require verified copies from the same graph and retain every distinct test increase', () => {
  const nodes = new Map(),
    checks = new Map();
  const store = { get: (table, id) => (table === 'tickets' ? nodes : checks).get(id) };
  const add = (id, dependencies, count) => {
    const ticket = {
      ...tickets[0],
      id,
      dependencies,
      status: 'review',
      verified: { revision: 1, checksRunId: id, tree: id.repeat(64) },
      phases: [{ status: 'completed' }],
      workCopy: { status: 'active', path: '/copy/' + id }
    };
    nodes.set(id, ticket);
    checks.set(id, {
      id,
      ticketId: id,
      projectId: project.id,
      type: 'verification',
      revision: 1,
      status: 'succeeded',
      report: {
        passed: true,
        tree: ticket.verified.tree,
        checks: [{ kind: 'test', passed: true, tests: { status: 'observed', count } }]
      }
    });
    return ticket;
  };
  add('a', [], 5);
  add('b', ['a'], 7);
  const c = add('c', ['a'], 9);
  c.concurrent = { paths: ['c.js', 'c.test.js'] };
  add('d', ['a'], 6);
  add('e', ['b', 'c'], 12);
  add('f', ['c', 'd'], 11);
  const join = { ...tickets.at(-1), dependencies: ['e', 'f', 'a'] };
  const floor = () => goalTestFloor(store, { ...project, inheritedTests: 2 }, join);
  assert.equal(floor(), 14);
  assert.equal(goalTestFloor(store, project, { ...join, concurrent: {} }), 15);
  const blockers = () => queueBlockers(join, [...nodes.values()], project);
  assert.deepEqual(blockers(), []);
  for (const patch of [
    { goalRunId: 'another' },
    { goalGraph: false },
    { workCopy: null },
    { verified: null },
    { status: 'done' }
  ]) {
    nodes.set('c', { ...c, ...patch });
    assert.deepEqual(
      blockers().map(t => t.id),
      ['c']
    );
  }
  nodes.set('c', c);
  checks.get('e').report.checks[0].tests.count = 10;
  assert.throws(floor, /verified regression/);
  checks.get('e').report.checks[0].tests.count = 12;
  checks.get('a').report.tree = 'different';
  assert.throws(floor, /verified regression/);
  checks.delete('a');
  assert.throws(floor, /verified regression/);
});

test('a 64-ticket goal scales down under pressure and joins all 63 verified branches exactly once', async t => {
  const readings = machine(t, 32);
  readings.total = 64;
  readings.available = 32;
  const { dir, cleanup } = await temporaryWorkspace(t, 'peyton-full-graph-');
  const store = createStore(dir);
  cleanup.defer(() => store.close());
  const ids = Array.from({ length: 64 }, (_, i) => 'module' + (i + 1));
  const drafts = ids.map((id, i) => draft(id, i === 63 ? Array.from({ length: 63 }, (_, k) => k + 1) : []));
  const state = { ...mission, ticketIds: ids, limits: { ...mission.limits, maxTokens: 1600000 } };
  const scope = { ...plan, importedTicketIds: ids, result: checkGoalPlan({ tickets: drafts }, project) };
  store.put('projects', project);
  store.put('local_settings', state);
  store.put('runs', scope);
  let peerReads = 0;
  const app = {
    active: new Map(),
    autopilot: { status: () => state },
    store: {
      ...store,
      get(table, id) {
        if (table === 'runs' && id.startsWith('build-')) peerReads++;
        return store.get(table, id);
      }
    }
  };
  const started = [];
  const queue = createQueue({
    store,
    canRun: job => !app.active.size || allowGoalOverlap(app, job.ticketId, job.id),
    notify: () => {},
    quote: async () => assert.fail(),
    startRun: async input => {
      const ticket = store.get('tickets', input.ticketId);
      const tokenAllowance = goalTurnBudget(state, store.all('runs'), ticket, input.type, app);
      const run = {
        ...input,
        tokenAllowance,
        id: 'build-' + ticket.id,
        missionId: state.runId,
        projectId: project.id,
        status: 'running',
        startedAt: state.startedAt
      };
      started.push(ticket.id);
      store.put('runs', run);
      app.active.set(run.id, true);
      return run;
    }
  });
  app.queue = queue;
  cleanup.defer(() => queue.close());
  for (const [i, id] of ids.entries()) {
    const last = i === 63;
    store.put('tickets', {
      ...store.newTicket(project, goalDraft(drafts[i], last, project), id),
      status: 'ready',
      goalRunId: state.goalRunId,
      goalGraph: true,
      goalFinal: last,
      dependencies: goalDependencies(drafts, ids, i)
    });
    store.put('queue', { ...queue.enqueue({ ticketId: id }), missionId: state.runId });
  }
  function finish(runId) {
    const run = { ...store.get('runs', runId), status: 'succeeded', usage: { inputTokens: 150 } };
    const ticket = store.get('tickets', run.ticketId);
    const tree = 'a'.repeat(64),
      checkId = 'check-' + ticket.id;
    ticket.status = 'review';
    ticket.phases[0].status = 'completed';
    ticket.workCopy = { status: 'active', path: '/copy/' + ticket.id };
    ticket.verified = { revision: 1, tree, checksRunId: checkId };
    store.put('tickets', ticket);
    store.put('runs', run);
    store.put('runs', {
      id: checkId,
      ticketId: ticket.id,
      projectId: project.id,
      revision: 1,
      type: 'verification',
      status: 'succeeded',
      report: {
        tree,
        passed: true,
        checks: [{ kind: 'test', passed: true, tests: { status: 'observed', count: ticket.goalFinal ? 64 : 1 } }]
      }
    });
    app.active.delete(runId);
    queue.onRunFinished(run);
  }
  async function waitForWorkers(n) {
    await t.waitFor(() => assert.equal(app.active.size, n), { interval: 10, timeout: 10000 });
    await setImmediate();
    assert.equal(app.active.size, n);
    const runs = store.all('runs');
    assert.ok(
      runs.reduce((n, r) => n + (r.status === 'running' ? r.tokenAllowance : (r.usage?.inputTokens ?? 0)), 0) <=
        state.limits.maxTokens
    );
  }
  await waitForWorkers(16);
  assert.equal(started.length, 16);
  assert.equal(queue.goalDemand(state), 47);
  finish('build-module1');
  peerReads = 0;
  for (const id of ids.slice(16, 25)) assert.ok(allowGoalOverlap(app, id, queue.current(id).id));
  assert.equal(peerReads, 15);
  // Drop to a serial host without cancelling existing workers or admitting
  // a replacement while above the new ceiling.
  readings.available = 1;
  for (const runId of [...app.active.keys()].slice(1)) finish(runId);
  await waitForWorkers(1);
  assert.equal(started.length, 16);
  readings.available = 5;
  queue.kick();
  await waitForWorkers(4);
  assert.equal(started.length, 19);
  readings.available = 32;
  for (const n of [16, 16, 12, 1]) {
    for (const runId of [...app.active.keys()]) finish(runId);
    await waitForWorkers(n);
  }
  assert.deepEqual(started, ids);
  assert.equal(goalTestFloor(store, project, store.get('tickets', ids.at(-1))), 63);
  finish('build-module64');
  await setImmediate();
  assert.ok(queue.list().every(j => j.status === 'completed'));
});

test('two failed gates defer speculative starts, reserve resources for repairs, then release the pool', async t => {
  const { dir, cleanup } = await temporaryWorkspace(t, 'peyton-recovery-pool-');
  const store = createStore(dir);
  cleanup.defer(() => store.close());
  store.put('projects', project);
  const state = { ...mission, roadmap: goalRoadmap(tickets) };
  store.put('local_settings', state);
  store.put('runs', plan);
  const started = [];
  const queue = createQueue({
    store,
    canRun: () => !started.length,
    notify: () => {},
    quote: async () => assert.fail(),
    startRun: async input => {
      started.push(input.ticketId);
      return { id: 'run-' + input.ticketId };
    }
  });
  cleanup.defer(() => queue.close());
  for (const ticket of tickets) {
    store.put('tickets', ticket);
    store.put('queue', { ...queue.enqueue({ ticketId: ticket.id }), missionId: 'm' });
  }
  const original = queue.current('a');
  const steps = ['bad1', 'bad2'].map(runId => ({ runId, phaseId: 'phase', trigger: 'checks', revision: 1 }));
  const active = {
    ...original,
    runIds: ['bad1', 'bad2', 'repair'],
    activeRunId: 'repair',
    status: 'running',
    goalReplans: steps
  };
  store.put('queue', active);
  await setImmediate();
  assert.equal(queue.goalDemand(state), 0);
  assert.deepEqual(started, []);
  store.put('tickets', {
    ...tickets[0],
    status: 'review',
    verified: { revision: 1 },
    workCopy: { status: 'active', path: '/copy' },
    phases: [{ id: 'phase', status: 'completed' }]
  });
  store.put('queue', { ...active, activeRunId: null, status: 'completed' });
  assert.equal(queue.goalDemand(state), 5);
  queue.kick();
  await t.waitFor(() => assert.deepEqual(started, ['b']));
});

test('portfolio grants limit both graph and paired ticket dispatch even on a large machine', t => {
  machine(t, 16);
  const app = {
    store: { get: () => ({ ...project, goalWorkerCap: 1 }) },
    active: new Map(),
    queue: { goalDemand: () => 6 }
  };
  for (const ticket of [{ goalGraph: true }, { concurrent: {} }]) {
    assert.equal(goalTurnBudget(mission, [], ticket, 'execute', app), 400000);
    app.active.set('peer', true);
    assert.throws(() => goalTurnBudget(mission, [], ticket, 'verification', app), { code: 'PEYTON_WORK_BUSY' });
    app.active.clear();
  }
});

async function portfolioFixture(t) {
  const { dir, cleanup } = await temporaryWorkspace(t, 'peyton-portfolio-pool-');
  const store = createStore(dir);
  cleanup.defer(() => store.close());
  const app = {
    store,
    active: new Map(),
    autopilot: { status: id => store.get('local_settings', 'autopilot:' + id) }
  };
  const make = (id, cap = 1) => {
    const p = {
      ...project,
      id,
      path: '/builds/' + id,
      goalFamilyId: id,
      goalWorkerCap: cap,
      goalSelfHosted: true,
      goalWeb: true,
      goalApi: true,
      goalPersistent: true,
      localWorkers: true
    };
    store.put('projects', p);
    store.put('local_settings', { id: 'goal-care:' + id, initialWorkers: cap });
    const ticketId = id + '-ticket',
      jobId = id + '-queue';
    const state = {
      ...mission,
      id: 'autopilot:' + id,
      projectId: id,
      goalRunId: id + '-plan',
      runId: id + '-mission',
      ticketIds: [ticketId]
    };
    store.put('local_settings', state);
    const task = draft(id, undefined);
    store.put('runs', {
      ...plan,
      id: state.goalRunId,
      context: { project: p },
      projectId: id,
      importedTicketIds: [ticketId],
      result: checkGoalPlan({ tickets: [task] }, p)
    });
    const ticket = {
      ...tickets[0],
      ...goalDraft(task, true, p),
      id: ticketId,
      projectId: id,
      goalRunId: state.goalRunId,
      goalFinal: true,
      goalGraph: false,
      dependencies: []
    };
    store.put('tickets', ticket);
    const job = { id: jobId, projectId: id, ticketId, missionId: state.runId, status: 'queued' };
    store.put('queue', job);
    const run = {
      id: id + '-run',
      projectId: id,
      ticketId,
      missionId: state.runId,
      status: 'running',
      queueId: jobId,
      type: 'execute',
      provider: 'codex',
      tokenAllowance: 400000
    };
    return {
      p,
      ticket,
      state,
      job,
      run,
      can: () => allowGoalOverlap(app, ticketId, jobId),
      activate() {
        store.put('queue', { ...job, status: 'running', activeRunId: run.id });
        store.put('runs', run);
        app.active.set(run.id, new AbortController());
      }
    };
  };
  return { app, store, make };
}

test('managed serial tickets share host capacity across roots while keeping independent limits', async t => {
  const readings = machine(t, 3);
  const { app, store, make } = await portfolioFixture(t);
  const a = make('alpha'),
    b = make('beta'),
    c = make('gamma');
  a.activate();
  assert.equal(allowPortfolioScope(app, 'alpha'), false);
  assert.equal(allowPortfolioScope(app, 'beta'), true);
  assert.equal(canShareCoordinator(app, null), true);
  assert.equal(b.can(), true);
  assert.equal(goalTurnBudget(b.state, [], b.ticket, 'execute', app), 400000);
  b.activate();
  assert.equal(canShareCoordinator(app, 'gamma'), false);
  assert.equal(canShareCoordinator(app, 'gamma', true), true);
  assert.equal(c.can(), false);
  assert.throws(() => goalTurnBudget(c.state, [], c.ticket, 'execute', app), { code: 'PEYTON_WORK_BUSY' });
  readings.cores = 4;
  assert.equal(c.can(), true);
  for (const field of [
    { goalFamilyId: 'beta' },
    { goalWorkerCap: 4 },
    { workspace: 'work' },
    { goalSelfHosted: false },
    { restoredAt: 'restored' }
  ]) {
    store.put('projects', { ...a.p, ...field });
    assert.equal(c.can(), false, JSON.stringify(field));
  }
  store.put('projects', a.p);
  assert.equal(c.can(), true);
  app.active.get(a.run.id).abort();
  assert.equal(c.can(), false);
  assert.equal(canShareCoordinator(app, 'gamma', true), true);
  app.active.delete(a.run.id);
  assert.equal(c.can(), true);
  assert.equal(app.active.get(b.run.id).signal.aborted, false);
});

test('scoping, planning and delivery must carry distinct trusted grants to share ticket slots', async t => {
  machine(t);
  const { app, store, make } = await portfolioFixture(t);
  const a = make('alpha'),
    b = make('beta'),
    c = make('gamma');
  const run = {
    id: 'scope-alpha',
    projectId: a.p.id,
    status: 'running',
    type: 'scope',
    provider: 'codex',
    context: { project: a.p }
  };
  app.active.set(run.id, new AbortController());
  store.put('runs', run);
  assert.equal(b.can(), false);
  store.put('runs', { ...run, goal: { maxTokens: 400000 } });
  assert.equal(b.can(), true);
  assert.equal(a.can(), false);
  store.put('runs', {
    ...run,
    goalFamilyId: a.p.id,
    featureRoadmap: true,
    benchmarkTextOnly: true,
    startedAt: 'now',
    allowEdits: false
  });
  assert.equal(b.can(), false);
  store.put('local_settings', { id: 'goal-care:alpha', initialWorkers: 1, projectId: a.p.id, roadmapAt: 'now' });
  assert.equal(b.can(), true);
  assert.equal(a.can(), false);
  const controller = new AbortController();
  app.missionCheck = { projectId: b.p.id, runId: b.state.runId, controller };
  app.active.set('delivery:beta', controller);
  assert.equal(c.can(), false);
  store.put('local_settings', { ...b.state, packaging: true });
  assert.equal(c.can(), true);
  app.active.set('delivery:beta', new AbortController());
  assert.equal(c.can(), false);
});

test('a managed paired worker cannot spend the same reserved budget when another project frees a slot', async t => {
  machine(t, 3);
  const { app, make } = await portfolioFixture(t);
  const a = make('alpha'),
    b = make('beta', 2);
  const ticket = { ...b.ticket, concurrent: { paths: ['unit.js'] } };
  a.activate();
  const reserve = goalTurnBudget(b.state, [], ticket, 'execute', app);
  assert.equal(reserve, 400000);
  b.activate();
  app.active.delete(a.run.id);
  assert.throws(() => goalTurnBudget(b.state, [{ ...b.run, tokenAllowance: reserve }], ticket, 'execute', app), {
    code: 'PEYTON_WORK_BUSY'
  });
  app.active.delete(b.run.id);
  assert.equal(goalTurnBudget(b.state, [], ticket, 'execute', app), 200000);
});

test('admission holds slots between tickets, respects falling capacity and lets paid scopes finish', async t => {
  const readings = machine(t, 10);
  const { app, make, store } = await portfolioFixture(t);
  app.hasActive = () => app.active.size > 0;
  make('alpha');
  make('beta');
  make('gamma');
  assert.equal(portfolioBusy(app, 'alpha'), true);
  assert.equal(portfolioBusy(app, 'delta'), false);
  readings.cores = 4;
  assert.equal(portfolioBusy(app, 'delta'), true);
  assert.equal(portfolioBusy(app, 'delta', true), false);
  readings.cores = 10;
  const last = make('delta');
  assert.equal(portfolioBusy(app, 'epsilon'), true);
  store.put('local_settings', { ...last.state, status: 'finished' });
  assert.equal(portfolioBusy(app, 'epsilon'), false);
  store.put('projects', { ...last.p, goalFamilyId: null });
  store.put('local_settings', last.state);
  assert.equal(portfolioBusy(app, 'epsilon', true), true);
});

test('a concurrent successor requires its own reservation and unbroken verified lineage', async t => {
  const { store, make } = await portfolioFixture(t);
  const root = make('alpha'),
    second = make('second'),
    third = make('third');
  const mid = { ...second.p, previousProjectId: root.p.id, initialTree: 'a', goalFamilyId: root.p.id };
  const successor = { ...third.p, previousProjectId: mid.id, initialTree: 'b', goalFamilyId: root.p.id };
  store.put('projects', mid);
  store.put('projects', successor);
  for (const [item, hash] of [
    [root, 'a'],
    [second, 'b']
  ])
    store.put('local_settings', { ...item.state, status: 'finished', delivery: { hash } });
  const receipt = { id: 'goal-care:alpha', grant: { workers: 1 }, projectId: mid.id, followUpId: successor.id };
  store.put('local_settings', receipt);
  assert.equal(managedFamily(store, successor), 'alpha');
  assert.equal(managedFamily(store, mid), null);
  assert.equal(managedFamily(store, { ...successor, goalWorkerCap: 2 }), null);
  for (const change of [{ handedOff: true }, { followUpId: 'other' }, { projectId: root.p.id }]) {
    store.put('local_settings', { ...receipt, ...change });
    assert.equal(managedFamily(store, successor), null);
  }
  store.put('local_settings', receipt);
  store.put('projects', { ...mid, initialTree: 'changed' });
  assert.equal(managedFamily(store, successor), null);
});
