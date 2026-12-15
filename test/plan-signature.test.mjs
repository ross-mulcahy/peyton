import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createApp } from '../server.mjs';
import { planSignature, planUnchanged, planChangedReason, continuationSignature } from '../lib/queue.mjs';

const project = { id: 'p', name: 'P' };
const ticket = {
  id: 't',
  revision: 1,
  title: 'T',
  requirements: 'R',
  acceptance: 'A',
  provider: 'codex',
  dependencies: [],
  notes: [],
  screenshots: [],
  phases: [{ id: 'b', name: 'Build', assignment: null }]
};

test('AU-10: reviewed notes retain the continuation scope signature; requirements, access and assignments cannot', () => {
  const signature = continuationSignature(ticket, project);
  assert.equal(continuationSignature({ ...ticket, notes: [{ text: 'Clarified observation' }] }, project), signature);
  for (const change of [
    { revision: 2 },
    { requirements: 'Different scope' },
    { acceptance: 'Different criteria' },
    { dependencies: ['new'] },
    { riskFirst: 'New assumption' },
    { phases: [{ ...ticket.phases[0], assignment: { provider: 'different' } }] }
  ])
    assert.notEqual(continuationSignature({ ...ticket, ...change }, project), signature);
  assert.notEqual(continuationSignature(ticket, { ...project, path: '/different' }), signature);
  assert.notEqual(continuationSignature(ticket, { ...project, permissions: [{ id: 'new' }] }), signature);
});

test('screenshots are not a plan change, and entries signed before the change still match', () => {
  const job = { signature: planSignature(ticket, project) };
  const withShot = { ...ticket, screenshots: [{ id: 's', caption: 'Look here', bytes: 10 }] };
  assert.ok(planUnchanged(job, withShot, project));
  assert.ok(planUnchanged({ signature: planSignature(ticket, project, { screenshots: true }) }, ticket, project));
  assert.ok(!planUnchanged(job, { ...ticket, notes: [{ id: 'n', text: 'Use red' }] }, project));
  assert.ok(!planUnchanged(job, { ...ticket, requirements: 'R2' }, project));
});

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'peyton-plan-'));
  const app = createApp({
    dataDir: dir,
    connectionOptions: { env: {} },
    checkCodex: async () => ({ available: true }),
    workers: {
      codex: async () => ({ outcome: 'completed', summary: 'Done with evidence.', deliverables: ['x'], questions: [] })
    }
  });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`,
    token = (await (await fetch(base + '/api/state')).json()).csrf;
  const post = async (path, body) => {
    const response = await fetch(base + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Peyton-Token': token },
      body: JSON.stringify(body)
    });
    const data = await response.json();
    assert.equal(response.status, 200, JSON.stringify(data));
    return data;
  };
  const p = await post('/api/projects', { name: 'Plan fixture', workspace: 'work', brief: 'Brief' });
  const tk = await post('/api/tickets', {
    projectId: p.id,
    title: 'Plan ticket',
    requirements: 'Write it',
    acceptance: 'Written',
    phases: ['Build'],
    provider: 'codex'
  });
  return { app, post, ticket: tk };
}
const until = async (fn, ms = 10000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise(r => setTimeout(r, 10));
  }
  throw Error('Timed out');
};

test('a screenshot attached while queued does not pause the entry', async t => {
  const f = await fixture(t);
  await f.post('/api/queue/settings', { paused: true });
  const job = await f.post('/api/queue', { ticketId: f.ticket.id, mode: 'continue' });
  const stored = f.app.store.get('tickets', f.ticket.id);
  f.app.store.put('tickets', {
    ...stored,
    // Removed, so the stub worker run does not need an image file; it still changes ticket.screenshots.
    screenshots: [
      {
        id: 's',
        caption: 'Button',
        bytes: 10,
        createdAt: new Date().toISOString(),
        removedAt: new Date().toISOString()
      }
    ]
  });
  await f.post('/api/queue/settings', { paused: false });
  await until(() => f.app.store.get('queue', job.id).status === 'completed');
  assert.notEqual(f.app.store.get('queue', job.id).reason, planChangedReason);
});

test('a paused "Blocked on Peyton" entry whose plan changed says it needs review instead of keeping the old blocker', async t => {
  const f = await fixture(t);
  await f.post('/api/queue/settings', { paused: true });
  const job = await f.post('/api/queue', { ticketId: f.ticket.id, mode: 'continue' });
  f.app.store.put('queue', {
    ...f.app.store.get('queue', job.id),
    status: 'paused',
    reason: 'Blocked on Peyton: native checks needed.',
    signature: 'f'.repeat(64)
  });
  await f.post('/api/queue/settings', { paused: false });
  await until(() => f.app.store.get('queue', job.id).reason === planChangedReason);
  assert.equal(f.app.store.get('queue', job.id).status, 'paused');
});

test('run settings are not a plan change, and entries signed over the whole project still match', () => {
  const job = { signature: planSignature(ticket, project) };
  for (const change of [
    { isolation: 'ticket' },
    { runTimeLimitMinutes: 45 },
    { signing: { status: 'approved' } },
    { autonomy: 'L3' },
    { updatedAt: '2026-12-10T23:00:00Z' }
  ])
    assert.ok(planUnchanged(job, ticket, { ...project, ...change }), JSON.stringify(change));
  assert.ok(!planUnchanged(job, ticket, { ...project, brief: 'New goal' }));
  const legacy = { signature: planSignature(ticket, { ...project, isolation: 'shared' }, { legacy: true }) };
  assert.ok(planUnchanged(legacy, ticket, { ...project, isolation: 'shared' }));
});
