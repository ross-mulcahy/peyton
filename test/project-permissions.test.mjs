import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server.mjs';
import { grantPermission, activePermissions, assertProjectPermission } from '../lib/project-permissions.mjs';
const approval = {
  approve: true,
  capability: 'authenticated-testing',
  resource: 'Locally authenticated test connection',
  actions: ['load_inbox', 'refresh'],
  limits: 'Read-only. No sending, deletion or credential access.'
};
test('specific owner approvals are project/folder-bound, reject broader actions and retain revocation history', () => {
  let project = { id: 'a', path: '/project', permissions: [] };
  assert.throws(() => grantPermission(project, { ...approval, approve: false }));
  const g = grantPermission(project, approval);
  project.permissions.push(g);
  const request = { permissionId: g.id, capability: g.capability, resource: g.resource, actions: ['refresh'] };
  assert.equal(assertProjectPermission(project, request).id, g.id);
  for (const change of [{ actions: ['delete'] }, { resource: 'Another account' }, { capability: 'external-changes' }])
    assert.throws(() => assertProjectPermission(project, { ...request, ...change }), { status: 403 });
  assert.equal(activePermissions({ ...project, id: 'b' }).length, 0);
  assert.equal(activePermissions({ ...project, path: '/other' }).length, 0);
  assert.throws(() => grantPermission(project, approval), { status: 409 });
  g.status = 'revoked';
  assert.equal(activePermissions(project).length, 0);
  assert.throws(() => assertProjectPermission(project, request), { status: 403 });
});
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'peyton-permissions-'));
  const folder = join(dir, 'project');
  await mkdir(folder);
  const seen = [];
  const app = createApp({
    dataDir: join(dir, 'data'),
    connectionOptions: { env: {} },
    checkCodex: async () => ({ available: true }),
    workers: {
      codex: async ({ run, prompt }) => {
        seen.push({ run, prompt });
        return run.type === 'scope'
          ? {
              summary: 'Plan',
              tickets: [{ title: 'Draft', requirements: 'One task', acceptance: 'Checked', phases: ['Build'] }]
            }
          : {
              outcome: 'completed',
              summary: 'Local test only; no live session used.',
              deliverables: [],
              questions: []
            };
      }
    }
  });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`,
    token = (await (await fetch(base + '/api/state')).json()).csrf;
  const req = async (p, b, method = 'POST') => {
    const r = await fetch(base + p, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Peyton-Token': token },
      ...(b === undefined ? {} : { body: JSON.stringify(b) })
    });
    return { status: r.status, data: await r.json() };
  };
  const p = (
    await req('/api/projects', {
      name: 'Permission test',
      workspace: 'personal',
      path: folder,
      folderAccess: 'read-write'
    })
  ).data;
  const ticket = async (projectId = p.id) =>
    (
      await req('/api/tickets', {
        projectId,
        title: 'Task',
        requirements: 'Do local work.',
        acceptance: 'Checked.',
        provider: 'codex',
        phases: ['Build']
      })
    ).data;
  const wait = async id => {
    for (let i = 0; i < 200; i++) {
      if (app.store.get('runs', id).status !== 'running') return;
      await new Promise(r => setTimeout(r, 5));
    }
    throw Error('Timed out');
  };
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { app, dir, p, req, ticket, wait, seen };
}
test('permissions inherit across tickets, remain informational for scoping, and do not cross projects', async t => {
  const f = await fixture(t);
  assert.equal(
    (
      await f.req(`/api/projects/${f.p.id}/permissions`, {
        ...approval,
        approve: false,
        expectedUpdatedAt: f.p.updatedAt
      })
    ).status,
    400
  );
  const approved = await f.req(`/api/projects/${f.p.id}/permissions`, {
    ...approval,
    expectedUpdatedAt: f.p.updatedAt
  });
  assert.equal(approved.status, 200);
  const grant = approved.data.permissions[0];
  const operation = {
    permissionId: grant.id,
    capability: grant.capability,
    resource: grant.resource,
    actions: ['refresh']
  };
  for (let i = 0; i < 2; i++) {
    const ticket = await f.ticket();
    const started = await f.req('/api/runs', { type: 'execute', ticketId: ticket.id, projectOperation: operation });
    assert.equal(started.status, 200);
    await f.wait(started.data.id);
    const r = f.app.store.get('runs', started.data.id);
    assert.equal(r.context.projectPermissions[0].id, grant.id);
    assert.equal(r.context.projectPermissions[0].executable, true);
    assert.match(f.seen.at(-1).prompt, /use a matching grant without asking for it again/);
  }
  const scope = await f.req('/api/runs', { type: 'scope', projectId: f.p.id, brief: 'Plan only' });
  assert.equal(scope.status, 200);
  await f.wait(scope.data.id);
  assert.equal(f.app.store.get('runs', scope.data.id).context.projectPermissions[0].executable, false);
  assert.equal(scope.data.allowEdits, false);
  const p2 = (await f.req('/api/projects', { name: 'Other project', workspace: 'personal' })).data,
    t2 = await f.ticket(p2.id);
  assert.equal(
    (await f.req('/api/runs', { type: 'execute', ticketId: t2.id, projectOperation: operation })).status,
    403
  );
  const fresh = f.app.store.get('projects', f.p.id);
  assert.equal(
    (await f.req(`/api/projects/${f.p.id}/permissions/${grant.id}`, { action: 'revoke', expectedUpdatedAt: 'stale' }))
      .status,
    409
  );
  assert.equal(
    (
      await f.req(`/api/projects/${f.p.id}/permissions/${grant.id}`, {
        action: 'revoke',
        expectedUpdatedAt: fresh.updatedAt
      })
    ).status,
    200
  );
  const t3 = await f.ticket();
  assert.equal(
    (await f.req('/api/runs', { type: 'execute', ticketId: t3.id, projectOperation: operation })).status,
    403
  );
  assert.equal(f.app.store.get('projects', f.p.id).permissions[0].status, 'revoked');
});

test('backups preserve project approvals and accept legacy live-confirmation policy history', async t => {
  const f = await fixture(t);
  await f.req(`/api/projects/${f.p.id}/permissions`, { ...approval, expectedUpdatedAt: f.p.updatedAt });
  const ticket = await f.ticket();
  const current = f.app.store.get('tickets', ticket.id);
  current.changeLog = [
    {
      id: crypto.randomUUID(),
      kind: 'live_confirmation_policy',
      text: 'Owner requires real connection confirmation.',
      at: new Date().toISOString()
    }
  ];
  f.app.store.put('tickets', current);
  assert.equal((await f.req('/api/backups', {})).status, 200);
  const project = f.app.store.get('projects', f.p.id);
  project.permissions[0].projectId = 'another-project';
  f.app.store.put('projects', project);
  assert.equal((await f.req('/api/backups', {})).status, 400);
});

test('permission lookup detection only routes internal administration, leaving product decisions and observations alone', async () => {
  const { permissionAdministrationQuestion } = await import('../lib/project-permissions.mjs');
  for (const q of [
    'Does the project’s permissions list show this action?',
    'Is the permission entry saved?',
    'Can you record a project permission for this action?',
    'Please check the project permissions.'
  ])
    assert.equal(permissionAdministrationQuestion(q), true, q);
  for (const q of [
    'Should the project permission include saving drafts or only opening messages?',
    'May I mark an opened message as read?',
    'Does the app show an error when you save a message?',
    'Which folder should the export use?'
  ])
    assert.equal(permissionAdministrationQuestion(q), false, q);
});
