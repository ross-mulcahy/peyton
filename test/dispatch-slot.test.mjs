import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createApp } from '../server.mjs';
import { createStore } from '../lib/store.mjs';
import { createQueue } from '../lib/queue.mjs';
import { workBusy } from '../lib/work-busy.mjs';
import { assessment } from './decision-helpers.mjs';

const completed = { outcome: 'completed', summary: 'Synthetic document complete.', deliverables: [], questions: [] };
async function until(predicate) {
  for (let i = 0; i < 500; i++) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw Error('Expected dispatch state did not arrive');
}
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'peyton-dispatch-slot-'));
  let gate = false,
    release,
    entered,
    checks = 0,
    concurrent = 0,
    maximum = 0;
  const waiting = new Promise(resolve => {
    release = resolve;
  });
  const authenticating = new Promise(resolve => {
    entered = resolve;
  });
  const app = createApp({
    dataDir: dir,
    connectionOptions: { env: {} },
    checkCodex: async () => {
      checks++;
      if (gate) {
        entered();
        await waiting;
      }
      return { available: true };
    },
    workers: {
      codex: async ({ run }) => {
        maximum = Math.max(maximum, ++concurrent);
        await new Promise(resolve => setTimeout(resolve, 20));
        concurrent--;
        return run.type === 'decision' ? assessment({ action: 'resume' }) : completed;
      }
    }
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    release();
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`,
    token = (await (await fetch(base + '/api/state')).json()).csrf;
  async function req(path, body) {
    const response = await fetch(base + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Peyton-Token': token },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    return { status: response.status, data: await response.json() };
  }
  async function post(path, body) {
    const r = await req(path, body);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    return r.data;
  }
  const project = await post('/api/projects', { name: 'Dispatch fixture', workspace: 'personal', autonomy: 'L3' });
  const ticket = title =>
    post('/api/tickets', {
      projectId: project.id,
      title,
      requirements: 'Write a synthetic document.',
      acceptance: 'Document can be reviewed.',
      phases: ['Write', 'Verify'],
      provider: 'codex'
    });
  return {
    app,
    project,
    ticket,
    req,
    post,
    waitAuth: () => authenticating,
    release: () => release(),
    hold: () => {
      gate = true;
    },
    checks: () => checks,
    maximum: () => maximum
  };
}

test('AU-03: authentication reserves one launch slot and excludes competing starts and backups', async t => {
  const f = await fixture(t),
    first = await f.ticket('First'),
    second = await f.ticket('Second');
  f.hold();
  const pending = f.req('/api/runs', { type: 'execute', ticketId: first.id });
  await f.waitAuth();
  assert.equal((await f.req('/api/desktop/status')).data.active, true);
  const checks = f.checks();
  const competing = await f.req('/api/runs', { type: 'execute', ticketId: second.id });
  assert.equal(competing.status, 409);
  assert.match(competing.data.error, /Wait for the current operation/);
  assert.equal(f.checks(), checks);
  assert.equal((await f.req('/api/backups', {})).status, 409);
  f.release();
  const started = await pending;
  assert.equal(started.status, 200, JSON.stringify(started.data));
  await until(() => f.app.store.get('runs', started.data.id).status !== 'running');
  const next = await f.post('/api/runs', { type: 'execute', ticketId: second.id });
  await until(() => f.app.store.get('runs', next.id).status !== 'running');
  assert.equal(f.maximum(), 1);
});

test('AU-10: a queued launch and a due decision review finish without stopping project autopilot', async t => {
  const f = await fixture(t),
    first = await f.ticket('Build'),
    second = await f.ticket('Waiting assessment');
  f.hold();
  await f.post(`/api/projects/${f.project.id}/autopilot`, { action: 'start', maxMinutes: 5, maxTokens: 100000 });
  await f.waitAuth();
  await f.post(`/api/tickets/${second.id}/notes`, { text: 'Keep the already agreed scope.' });
  const review = f.app.store.get('tickets', second.id).decisionReviews.at(-1);
  f.app.store.put('tickets', {
    ...f.app.store.get('tickets', second.id),
    decisionReviews: [{ ...review, eligibleAt: '2000-01-01T00:00:00Z' }]
  });
  // The pending assessment is due while queue authentication still owns the slot.
  const checks = f.checks();
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(f.checks(), checks);
  assert.equal(f.app.store.get('tickets', second.id).decisionReviews.at(-1).status, 'pending');
  f.release();
  await until(() => [first, second].every(t => f.app.store.get('tickets', t.id).status === 'review'));
  assert.equal(f.maximum(), 1);
  assert.ok(f.app.store.all('queue').every(j => j.status === 'completed'));
  assert.ok(!f.app.store.all('notifications').some(n => /Work is already active/.test(n.message)));
  const state = (await f.req('/api/state')).data;
  assert.notEqual(state.autopilot[0].stopKind, 'stopped');
  assert.equal(f.app.store.get('tickets', second.id).decisionReviews.at(-1).appliedBy, 'peyton');
});

test('AU-03: contention leaves queued work and spending authority unchanged; real launch errors still pause', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'peyton-queue-contention-')),
    store = createStore(dir);
  let queue,
    attempts = 0,
    mode = 'busy';
  t.after(async () => {
    queue.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const project = store.put('projects', {
      id: 'p',
      name: 'P',
      workspace: 'personal',
      path: '',
      createdAt: 'now',
      updatedAt: 'now'
    }),
    ticket = store.newTicket(project, {
      title: 'T',
      requirements: 'R',
      acceptance: 'A',
      provider: 'codex',
      phases: ['Build']
    });
  store.put('tickets', ticket);
  const notices = [];
  queue = createQueue({
    store,
    canRun: () => true,
    quote: async () => ({}),
    cancelRun: () => {},
    notify: n => notices.push(n),
    startRun: async () => {
      attempts++;
      if (mode === 'busy') throw workBusy();
      throw Error('Actual launch failure');
    }
  });
  const job = queue.enqueue({ ticketId: ticket.id, mode: 'continue' });
  await until(() => attempts === 1);
  assert.equal(store.get('queue', job.id).status, 'queued');
  assert.equal(notices.length, 0);
  assert.equal(store.all('runs').length, 0);
  mode = 'failure';
  queue.kick();
  await until(() => store.get('queue', job.id).status === 'paused');
  assert.equal(store.get('queue', job.id).waitingOn, 'failure');
  assert.match(store.get('queue', job.id).reason, /Actual launch failure/);
});
