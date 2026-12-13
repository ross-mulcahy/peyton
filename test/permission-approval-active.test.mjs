import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server.mjs';
import { assessment } from './decision-helpers.mjs';
import { permissionAdded, grantPermission } from '../lib/project-permissions.mjs';
import { planUnchanged } from '../lib/queue.mjs';

const permission = {
  capability: 'authenticated-testing',
  resource: 'One synthetic test message',
  actions: ['save one attachment in the project folder'],
  limits: 'One owner-selected test message only. No sending, deletion or mailbox changes.'
};
const done = { outcome: 'completed', summary: 'Synthetic work complete.', deliverables: [], questions: [] };
async function until(predicate) {
  for (let i = 0; i < 500; i++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw Error('Expected state did not arrive');
}
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'peyton-active-permission-'));
  let holdId, release;
  const app = createApp({
    dataDir: dir,
    connectionOptions: { env: {} },
    checkCodex: async () => ({ available: true }),
    workers: {
      codex: async ({ run, signal }) => {
        if (run.type === 'decision') return assessment({ action: 'authorize', permissionRequest: permission });
        if (run.ticketId === holdId) {
          holdId = null;
          await new Promise(resolve => {
            release = resolve;
            if (signal.aborted) resolve();
            else signal.addEventListener('abort', resolve, { once: true });
          });
        }
        return done;
      }
    }
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    release?.();
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const token = (await (await fetch(base + '/api/state')).json()).csrf;
  async function req(path, body) {
    const r = await fetch(base + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Peyton-Token': token },
      body: JSON.stringify(body)
    });
    return { status: r.status, data: await r.json() };
  }
  async function post(path, body) {
    const result = await req(path, body);
    assert.equal(result.status, 200, JSON.stringify(result.data));
    return result.data;
  }
  const project = await post('/api/projects', { name: 'Permission fixture', workspace: 'personal' });
  const ticket = (projectId = project.id) =>
    post('/api/tickets', {
      projectId,
      title: 'Synthetic ticket',
      requirements: 'Do local work.',
      acceptance: 'Observed.',
      phases: ['Build', 'Verify'],
      provider: 'codex'
    });
  return {
    app,
    project,
    req,
    post,
    ticket,
    hold: id => {
      holdId = id;
    },
    released: () => Boolean(release),
    release: () => release?.()
  };
}

test('permission approval during another ticket run preserves its snapshot and all existing queue gates', async t => {
  const f = await fixture(t),
    target = await f.ticket();
  await f.post(`/api/tickets/${target.id}/notes`, { text: 'Request this exact external action.' });
  await until(() => f.app.store.get('tickets', target.id).decisionReviews?.at(-1)?.status === 'ready');
  const review = f.app.store.get('tickets', target.id).decisionReviews.at(-1);
  await f.post('/api/queue/settings', { paused: true });
  const held = await f.ticket(),
    peer = await f.ticket(),
    paused = await f.ticket(),
    stale = await f.ticket();
  const otherProject = await f.post('/api/projects', { name: 'Other project', workspace: 'personal' }),
    foreign = await f.ticket(otherProject.id);
  const jobs = [];
  for (const ticket of [held, peer, paused, stale, foreign])
    jobs.push(await f.post('/api/queue', { ticketId: ticket.id, mode: 'continue' }));
  await f.post(`/api/queue/${jobs[2].id}/pause`, {});
  const pausedBefore = f.app.store.get('queue', jobs[2].id),
    foreignBefore = f.app.store.get('queue', jobs[4].id);
  const changed = f.app.store.get('tickets', stale.id);
  f.app.store.put('tickets', { ...changed, requirements: 'A new, unapproved plan' });
  f.app.store.put('queue', {
    ...f.app.store.get('queue', jobs[1].id),
    approval: { maxUsd: 1, signature: jobs[1].signature }
  });
  f.hold(held.id);
  await f.post('/api/queue/settings', { paused: false });
  await until(f.released);
  const running = f.app.store.where('runs', 'ticketId', held.id).at(-1),
    snapshot = structuredClone(running.context);
  const approved = await f.post(`/api/tickets/${target.id}/decision-reviews/${review.id}/resolve`, {
    resolution: 'approve'
  });
  assert.ok(approved.decisionReviews.at(-1).approvedPermissionId);
  const project = f.app.store.get('projects', f.project.id),
    grant = project.permissions[0];
  assert.deepEqual(grant.actions, permission.actions);
  assert.deepEqual(f.app.store.get('runs', running.id).context, snapshot);
  assert.equal(snapshot.projectPermissions.length, 0);
  assert.equal(f.app.store.get('queue', jobs[0].id).status, 'running');
  assert.ok(planUnchanged(f.app.store.get('queue', jobs[0].id), f.app.store.get('tickets', held.id), project));
  assert.ok(planUnchanged(f.app.store.get('queue', jobs[1].id), f.app.store.get('tickets', peer.id), project));
  assert.equal(f.app.store.get('queue', jobs[1].id).approval, null);
  assert.equal(f.app.store.get('queue', jobs[2].id).status, 'paused');
  assert.equal(f.app.store.get('queue', jobs[2].id).reason, pausedBefore.reason);
  assert.equal(f.app.store.get('queue', jobs[3].id).signature, jobs[3].signature);
  assert.ok(!planUnchanged(f.app.store.get('queue', jobs[3].id), f.app.store.get('tickets', stale.id), project));
  assert.deepEqual(f.app.store.get('queue', jobs[4].id), foreignBefore);
  assert.equal(
    (await f.req(`/api/tickets/${target.id}/decision-reviews/${review.id}/resolve`, { resolution: 'approve' })).status,
    409
  );
  await f.post('/api/queue/settings', { paused: true });
  f.release();
  await until(() => f.app.store.get('runs', running.id).status !== 'running');
  await f.post('/api/queue/settings', { paused: false });
  await until(() => f.app.store.get('tickets', target.id).status === 'review');
  const future = f.app.store.where('runs', 'ticketId', target.id).filter(r => r.type === 'execute');
  assert.equal(future.length, 2);
  assert.ok(future.every(r => r.context.projectPermissions.some(g => g.id === grant.id && g.executable)));
  assert.equal(f.app.store.get('queue', jobs[2].id).status, 'paused');
});

test('project access can be added during unrelated work; revocation, stale approval and same-ticket decisions remain blocked', async t => {
  const f = await fixture(t),
    held = await f.ticket();
  f.hold(held.id);
  const run = await f.post('/api/runs', { type: 'execute', ticketId: held.id });
  await until(f.released);
  const other = await f.post('/api/projects', { name: 'Separate scope', workspace: 'personal' });
  const approved = await f.post(`/api/projects/${other.id}/permissions`, {
    ...permission,
    approve: true,
    expectedUpdatedAt: other.updatedAt
  });
  const grant = approved.permissions[0];
  assert.equal(f.app.store.get('runs', run.id).context.projectPermissions.length, 0);
  assert.equal(f.app.store.get('projects', f.project.id).permissions?.length ?? 0, 0);
  assert.equal(
    (
      await f.req(`/api/projects/${other.id}/permissions/${grant.id}`, {
        action: 'revoke',
        expectedUpdatedAt: approved.updatedAt
      })
    ).status,
    409
  );
  assert.equal(
    (await f.req(`/api/projects/${other.id}/permissions`, { ...permission, approve: true, expectedUpdatedAt: 'stale' }))
      .status,
    409
  );
  assert.equal(
    (
      await f.req(`/api/projects/${other.id}/permissions`, {
        ...permission,
        approve: false,
        expectedUpdatedAt: approved.updatedAt
      })
    ).status,
    400
  );
  await f.post(`/api/tickets/${held.id}/notes`, { text: 'An external permission still needs owner approval.' });
  const review = f.app.store.get('tickets', held.id).decisionReviews.at(-1);
  const blocked = await f.req(`/api/tickets/${held.id}/decision-reviews/${review.id}/resolve`, {
    resolution: 'approve'
  });
  assert.equal(blocked.status, 409);
  assert.match(blocked.data.error, /this ticket’s active run/);
});

test('queue adoption only recognizes an added owner grant within the unchanged project scope', () => {
  const before = { id: 'p', path: '/project', updatedAt: 'before', permissions: [] };
  const grant = grantPermission(before, { ...permission, approve: true });
  const after = { ...before, updatedAt: 'after', permissions: [grant] };
  assert.ok(permissionAdded(before, after));
  for (const change of [
    { id: 'other' },
    { path: '/other' },
    { brief: 'New requirements' },
    { permissions: [{ ...grant, projectPath: '/other' }] },
    { permissions: [{ ...grant, approvedBy: 'worker' }] }
  ])
    assert.equal(permissionAdded(before, { ...after, ...change }), false);
  const existing = { ...after, permissions: [grant] };
  const added = grantPermission(existing, { ...permission, approve: true, resource: 'Another explicit resource' });
  assert.equal(
    permissionAdded(existing, { ...existing, permissions: [{ ...grant, status: 'revoked' }, added] }),
    false
  );
});
