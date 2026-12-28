import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
import { fleetCapacity, dispatchCapacity, workerPlacement } from '../lib/goal-fleet.mjs';
import { goalTurnBudget } from '../lib/goal-schedule.mjs';

function small(t, aliases = 'guest-a,guest-b') {
  t.mock.method(os, 'availableParallelism', () => 2);
  const previous = process.env.PEYTON_GOAL_WORKERS;
  process.env.PEYTON_GOAL_WORKERS = aliases;
  t.after(() => {
    if (previous === undefined) delete process.env.PEYTON_GOAL_WORKERS;
    else process.env.PEYTON_GOAL_WORKERS = previous;
  });
  const queue = { kick: t.mock.fn() };
  const a = new AbortController(),
    b = new AbortController();
  const app = { queue, active: new Map([['a', a]]), startingRun: false };
  return { a, b, app, first: workerPlacement(app, { id: 'a' }, a) };
}

test('aliases reserve budget but only committed remote work earns local capacity', t => {
  const { app, first, a } = small(t);
  assert.equal(fleetCapacity(app).workers, 3);
  assert.equal(dispatchCapacity(app), 1);
  first.onRemote(true);
  first.onRemote(true);
  assert.equal(app.queue.kick.mock.callCount(), 1);
  assert.equal(dispatchCapacity(app), 2);
  assert.equal(fleetCapacity(app).offloaded, 1);
  first.onRemote(false);
  assert.equal(dispatchCapacity(app), 1);
  a.abort();
  first.onRemote(true);
  assert.equal(dispatchCapacity(app), 1);
  app.active.set('a', new AbortController());
  first.onRemote(true);
  assert.equal(dispatchCapacity(app), 1);
});

test('returning workers reacquire local capacity for retries and remain cancellable', async t => {
  const { app, first, b } = small(t);
  first.onRemote(true);
  app.active.set('b', b);
  const second = workerPlacement(app, { id: 'b' }, b);
  second.onRemote(true);
  assert.equal(dispatchCapacity(app), 3);
  first.onRemote(false);
  second.onRemote(false);
  let issued = 0;
  const pending = first.enter().then(() => issued++);
  await wait(15);
  assert.equal(issued, 0);
  const correction = second.enter().then(() => issued++);
  await wait(150);
  assert.equal(issued, 1);
  app.active.delete('b');
  await Promise.all([pending, correction]);
  assert.equal(issued, 2);
  app.active.set('b', b);
  second.onRemote(true);
  second.onRemote(false);
  const blocked = second.enter();
  b.abort();
  await assert.rejects(blocked, { name: 'AbortError' });
});

test('a small coordinator leaves tokens for parallel hosts without granting unconfirmed slots', t => {
  const { app, first } = small(t);
  const mission = { projectId: 'app', runId: 'mission', ticketIds: ['a', 'b', 'c'], limits: { maxTokens: 300000 } };
  const ticket = { goalGraph: true };
  app.store = { get: () => ({ goalFamilyId: 'app', goalWorkerCap: 3 }) };
  app.queue.goalDemand = () => 3;
  const budget = history => goalTurnBudget(mission, history, ticket, 'execute', app);
  const history = [{ id: 'a', missionId: 'mission', status: 'running', type: 'execute', tokenAllowance: 100000 }];
  assert.throws(() => budget(history), { code: 'PEYTON_WORK_BUSY' });
  first.onRemote(true);
  assert.equal(budget(history), 100000);
  first.onRemote(false);
  assert.throws(() => budget(history), { code: 'PEYTON_WORK_BUSY' });
  app.active.clear();
  assert.equal(budget([]), 100000);
});

test('only an exact imported edit at the verified build can claim remote credit', async () => {
  const { reviewedImport } = await import('../lib/goal-fleet.mjs');
  const tree = 'd'.repeat(64),
    stamp = { tree, buildRunId: 'accepted' };
  const privateImport = { worker: 2, recovered: false, hash: tree };
  const run = {
    id: 'accepted',
    type: 'execute',
    status: 'succeeded',
    goalChange: { before: 'e'.repeat(64), after: tree },
    privateImport: { ...privateImport, host: 'private' }
  };
  assert.deepEqual(reviewedImport([run], stamp), privateImport);
  for (const other of [
    { id: 'earlier' },
    { status: 'failed' },
    { goalChange: { before: tree, after: tree } },
    { privateImport: undefined, events: [privateImport] },
    ...[{ worker: 17 }, { worker: 0 }, { hash: 'f'.repeat(64) }, { recovered: 'no' }].map(fields => ({
      privateImport: { ...privateImport, ...fields }
    }))
  ]) {
    assert.equal(reviewedImport([{ ...run, ...other }], stamp), undefined);
  }
});
