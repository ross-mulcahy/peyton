import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, rename, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createApp } from '../server.mjs';
import { effectiveFileAccess } from '../lib/folder-access.mjs';
import { validateBackup } from '../lib/backups.mjs';
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'peyton-folder-access-'));
  const path = join(dir, 'project');
  await mkdir(path);
  const seen = [];
  const app = createApp({
    dataDir: join(dir, 'data'),
    checkCodex: async () => ({ available: true }),
    connectionOptions: { env: {} },
    getModels: async () => [{ model: 'default-model', isDefault: true, efforts: ['low', 'medium', 'high'] }],
    workers: {
      codex: async ({ run, directory }) => {
        seen.push(run);
        if (run.allowEdits) await writeFile(join(directory, 'verified-output.txt'), 'saved in authorized project');
        return run.type === 'scope'
          ? {
              summary: 'Scope remains read-only',
              tickets: [{ title: 'Draft', requirements: 'One task', acceptance: 'Checked', phases: ['Build'] }]
            }
          : { outcome: 'completed', summary: 'Phase checked', deliverables: ['Output'], questions: [] };
      }
    }
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const { csrf } = await (await fetch(base + '/api/state')).json();
  async function req(route, body, method = 'POST') {
    const r = await fetch(base + route, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json', 'X-Peyton-Token': csrf },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    return { status: r.status, data: await r.json() };
  }
  const project = (
    await req('/api/projects', { name: 'Authorized project', workspace: 'personal', path, folderAccess: 'read-write' })
  ).data;
  const ticket = async (phases = ['Build']) =>
    (
      await req('/api/tickets', {
        projectId: project.id,
        title: 'Build fixture',
        requirements: 'Save project output',
        acceptance: 'Output exists',
        phases
      })
    ).data;
  const wait = async id => {
    for (let i = 0; i < 150; i++) {
      const run = app.store.get('runs', id);
      if (run.status !== 'running') return run;
      await new Promise(r => setTimeout(r, 10));
    }
    throw Error('Timeout');
  };
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { app, dir, path, req, project, ticket, wait, seen };
}
test('project grant persists across direct runs and preserves explicit read-only overrides and read-only scoping', async t => {
  const f = await fixture(t);
  assert.equal(f.project.folderAccess.mode, 'read-write');
  const ticket = await f.ticket(['Build', 'Verify']);
  const first = await f.req('/api/runs', { type: 'execute', ticketId: ticket.id });
  assert.equal(first.status, 200);
  assert.equal(first.data.allowEdits, true);
  assert.equal(first.data.fileAccess.source, 'project-default');
  await f.wait(first.data.id);
  assert.equal(await readFile(join(f.path, 'verified-output.txt'), 'utf8'), 'saved in authorized project');
  const second = await f.req('/api/runs', { type: 'execute', ticketId: ticket.id, accessMode: 'read-only' });
  assert.equal(second.data.allowEdits, false);
  await f.wait(second.data.id);
  const another = await f.ticket();
  const third = await f.req('/api/runs', { type: 'execute', ticketId: another.id });
  assert.equal(third.data.allowEdits, true);
  await f.wait(third.data.id);
  const scope = await f.req('/api/runs', {
    type: 'scope',
    projectId: f.project.id,
    brief: 'Draft a plan',
    accessMode: 'read-write'
  });
  assert.equal(scope.data.allowEdits, false);
  await f.wait(scope.data.id);
  const backup = await f.req('/api/backups', {});
  const data = (await f.req(`/api/backups/${backup.data.id}/download`, undefined, 'GET')).data;
  assert.equal(validateBackup(data).data.projects[0].folderAccess.mode, 'read-write');
});
test('queued continuation inherits the persistent folder grant for every phase', async t => {
  const f = await fixture(t),
    ticket = await f.ticket(['Build', 'Verify']);
  const queued = await f.req('/api/queue', { ticketId: ticket.id, mode: 'continue' });
  assert.equal(queued.status, 200);
  assert.equal(queued.data.accessMode, 'inherit');
  for (let i = 0; i < 150 && f.app.store.get('queue', queued.data.id).status !== 'completed'; i++)
    await new Promise(r => setTimeout(r, 10));
  assert.equal(f.app.store.get('queue', queued.data.id).status, 'completed');
  assert.equal(f.seen.length, 2);
  assert.ok(f.seen.every(r => r.allowEdits));
});
test('revocation and folder changes remove inherited write access; symlink retargeting is rejected', async t => {
  const f = await fixture(t);
  const original = f.project;
  await f.req(`/api/projects/${original.id}`, { name: original.name, folderAccess: 'read-only' }, 'PATCH');
  let ticket = await f.ticket();
  let started = await f.req('/api/runs', { type: 'execute', ticketId: ticket.id });
  assert.equal(started.data.allowEdits, false);
  await f.wait(started.data.id);
  await f.req(`/api/projects/${original.id}`, { name: original.name, folderAccess: 'read-write' }, 'PATCH');
  const newPath = join(f.dir, 'other-project');
  await mkdir(newPath);
  const changed = (await f.req(`/api/projects/${original.id}`, { name: original.name, path: newPath }, 'PATCH')).data;
  assert.equal(changed.folderAccess.mode, 'read-only');
  await f.req(
    `/api/projects/${original.id}`,
    { name: original.name, path: f.path, folderAccess: 'read-write' },
    'PATCH'
  );
  await rename(f.path, f.path + '-original');
  await symlink(newPath, f.path);
  ticket = await f.ticket();
  started = await f.req('/api/runs', { type: 'execute', ticketId: ticket.id });
  assert.equal(started.status, 409);
  assert.match(started.data.error, /different location/);
});
test('project grant cannot turn assessments or text-only adapters into writers and strict overrides are validated', () => {
  const project = {
    path: '/project',
    folderAccess: { mode: 'read-write', path: '/project', grantedAt: new Date().toISOString() }
  };
  assert.equal(effectiveFileAccess({ type: 'decision', provider: 'codex', project, input: {} }).allowEdits, false);
  assert.equal(effectiveFileAccess({ type: 'execute', provider: 'deepseek', project, input: {} }).allowEdits, false);
  assert.throws(() =>
    effectiveFileAccess({ type: 'execute', provider: 'codex', project, input: { allowEdits: 'yes' } })
  );
  assert.throws(() =>
    effectiveFileAccess({ type: 'execute', provider: 'codex', project, input: { accessMode: 'unrestricted' } })
  );
});
