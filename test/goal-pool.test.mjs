import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { temporaryWorkspace } from './temporary-workspace.mjs';
import { createStore } from '../lib/store.mjs';
import { createQueue, queueBlockers } from '../lib/queue.mjs';
import { checkGoalPlan, goalDependencies, goalDraft } from '../lib/goal-plan.mjs';
import { allowGoalOverlap, goalTestFloor, goalTurnBudget, matchesGoalTicket } from '../lib/goal-schedule.mjs';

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

test('queue fills four isolated slots, including a replacement when a sibling settles during launch', async t => {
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
        startedAt: mission.startedAt
      };
      app.active.set(run.id, true);
      store.put('runs', run);
      return run;
    }
  });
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
  assert.equal(canLaunch('f'), true);
  assert.equal(canLaunch('g'), false);
  assert.equal(canLaunch('h'), false);
  const r = store.get('runs', 'run-d');
  for (const patch of [
    { missionId: 'foreign' },
    { projectId: 'other' },
    { type: 'scope' },
    { provider: 'deepseek' },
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
  await t.waitFor(() => assert.equal(started.length, 6));
  assert.equal(app.active.size, 4);
});

test('each worker holds only its unspent share, including streamed usage and unequal allocations', () => {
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
