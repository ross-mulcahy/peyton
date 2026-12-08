import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createApp } from '../server.mjs';
import { createStore } from '../lib/store.mjs';
import { validateBackup } from '../lib/backups.mjs';

const result = {
  outcome: 'completed',
  summary: 'Test output with evidence',
  deliverables: ['A saved text output'],
  questions: []
};
async function fixture(t, worker = async () => result, extra = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'peyton-trash-'));
  const driveRoot = join(directory, 'Drive');
  await mkdir(driveRoot);
  const app = createApp({
    dataDir: join(directory, 'data'),
    checkCodex: async () => ({ available: true }),
    connectionOptions: { env: {} },
    cloudOptions: { driveRoot, settleMs: 0 },
    workers: { codex: worker, deepseek: worker },
    ...extra
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`,
    csrf = (await (await fetch(base + '/api/state')).json()).csrf;
  const request = async (path, body, method = 'POST', token = csrf) => {
    const response = await fetch(base + path, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json', 'X-Peyton-Token': token },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    return { status: response.status, data: await response.json() };
  };
  const project = (await request('/api/projects', { name: 'Deletion test project', workspace: 'work' })).data;
  const ticket = async (input = {}) =>
    (
      await request('/api/tickets', {
        projectId: project.id,
        title: 'Deletion test ticket',
        requirements: 'Produce the output',
        acceptance: 'Inspected output',
        phases: ['Produce'],
        ...input
      })
    ).data;
  const preview = (kind, key) => request(`/api/trash/preview/${kind}/${key}`, undefined, 'GET');
  const remove = async (kind, key, fingerprint) =>
    request(
      `/api/${kind}/${key}`,
      { fingerprint: fingerprint ?? (await preview(kind, key)).data.fingerprint },
      'DELETE'
    );
  const restore = key => request(`/api/trash/${key}/restore`, {});
  const wait = async key => {
    for (let i = 0; i < 200; i++) {
      const run = app.store.get('runs', key);
      if (run.status !== 'running') return run;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw Error('Run timeout');
  };
  t.after(async () => {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { directory, driveRoot, app, request, project, ticket, preview, remove, restore, wait };
}

test('ideas move to recoverable Trash, disappear from state, reject stale writes, and restore with the same ID', async t => {
  const f = await fixture(t);
  const capture = (await f.request('/api/captures', { workspace: 'personal', text: 'An idea to recover' })).data;
  const deleted = await f.remove('captures', capture.id);
  assert.equal(deleted.status, 200);
  assert.equal(f.app.store.all('captures').length, 0);
  assert.throws(() => f.app.store.get('captures', capture.id), /Trash/);
  const state = (await f.request('/api/state', undefined, 'GET')).data;
  assert.equal(state.captures.length, 0);
  assert.equal(state.trash[0].workspace, 'personal');
  assert.equal(state.trash[0].counts.captures, 1);
  assert.equal((await f.request(`/api/captures/${capture.id}/convert`, { projectId: f.project.id })).status, 404);
  assert.equal((await f.restore(deleted.data.id)).status, 200);
  assert.equal(f.app.store.get('captures', capture.id).text, capture.text);
  assert.equal(f.app.store.all('trash').length, 0);
});

test('ticket deletion groups linked captures and runs and restores their relationships and outputs', async t => {
  const f = await fixture(t);
  const capture = (
    await f.request('/api/captures', { workspace: 'work', text: 'Create a linked ticket', projectId: f.project.id })
  ).data;
  let ticket = (await f.request(`/api/captures/${capture.id}/convert`, { projectId: f.project.id })).data;
  ticket = (
    await f.request(
      `/api/tickets/${ticket.id}`,
      { requirements: 'Produce output', acceptance: 'Output inspected', phases: ['Produce'], provider: 'codex' },
      'PATCH'
    )
  ).data;
  const run = (await f.request('/api/runs', { type: 'execute', ticketId: ticket.id })).data;
  await f.wait(run.id);
  const planned = (await f.preview('tickets', ticket.id)).data;
  assert.deepEqual(planned.counts, { projects: 0, tickets: 1, captures: 1, runs: 1 });
  const deleted = (await f.remove('tickets', ticket.id)).data;
  assert.equal(f.app.store.all('runs').length, 0);
  assert.equal(f.app.store.all('captures').length, 0);
  assert.equal((await f.request(`/api/runs/${run.id}/output`, undefined, 'GET')).status, 404);
  assert.equal((await f.request(`/api/tickets/${ticket.id}`, { title: 'Stale edit' }, 'PATCH')).status, 404);
  const saved = (await f.request('/api/backups', {})).data;
  validateBackup((await f.request(`/api/backups/${saved.id}/download`, undefined, 'GET')).data);
  assert.equal((await f.restore(deleted.id)).status, 200);
  assert.equal(f.app.store.get('tickets', ticket.id).captureId, capture.id);
  assert.equal(f.app.store.get('captures', capture.id).ticketId, ticket.id);
  assert.equal(f.app.store.get('runs', run.id).result.summary, result.summary);
});

test('project deletion includes its work, keeps unrelated ideas and disk files, and restores as one group', async t => {
  const f = await fixture(t);
  const projectFolder = join(f.directory, 'project');
  await mkdir(projectFolder);
  const sentinel = join(projectFolder, 'keep.txt');
  await writeFile(sentinel, 'User project file');
  await f.request(`/api/projects/${f.project.id}`, { name: f.project.name, path: projectFolder }, 'PATCH');
  const a = await f.ticket(),
    b = await f.ticket({ dependencies: [a.id] });
  await f.request('/api/captures', { workspace: 'work', text: 'Project idea', projectId: f.project.id });
  await f.request('/api/captures', { workspace: 'work', text: 'Unassigned idea' });
  const preview = (await f.preview('projects', f.project.id)).data;
  assert.equal(preview.dependents.length, 0);
  assert.equal(preview.counts.tickets, 2);
  const deleted = (await f.remove('projects', f.project.id)).data;
  assert.equal(f.app.store.all('projects').length, 0);
  assert.equal(f.app.store.all('tickets').length, 0);
  assert.equal(f.app.store.all('captures')[0].text, 'Unassigned idea');
  assert.equal(await readFile(sentinel, 'utf8'), 'User project file');
  assert.equal((await f.restore(deleted.id)).status, 200);
  assert.deepEqual(f.app.store.get('tickets', b.id).dependencies, [a.id]);
});

test('dependency links and stale previews block deletion without partial writes', async t => {
  const f = await fixture(t),
    a = await f.ticket(),
    b = await f.ticket({ dependencies: [a.id] });
  assert.equal((await f.remove('tickets', a.id)).status, 409);
  assert.equal(f.app.store.all('tickets').length, 2);
  assert.equal(f.app.store.all('trash').length, 0);
  const first = (await f.preview('projects', f.project.id)).data;
  await f.ticket({ title: 'New linked work' });
  assert.equal((await f.remove('projects', f.project.id, first.fingerprint)).status, 409);
  await f.request(`/api/tickets/${b.id}/planning`, { dependencies: [] });
  assert.equal((await f.remove('tickets', a.id)).status, 200);
});

test('separately deleted children require their parent restored first; converted ideas can be deleted independently', async t => {
  const f = await fixture(t),
    ticket = await f.ticket();
  const removedTicket = (await f.remove('tickets', ticket.id)).data;
  const removedProject = (await f.remove('projects', f.project.id)).data;
  assert.equal((await f.restore(removedTicket.id)).status, 409);
  await f.restore(removedProject.id);
  assert.equal((await f.restore(removedTicket.id)).status, 200);
  const capture = (await f.request('/api/captures', { workspace: 'work', text: 'Keep my ticket' })).data;
  const linked = (await f.request(`/api/captures/${capture.id}/convert`, { projectId: f.project.id })).data;
  assert.equal((await f.remove('captures', capture.id)).status, 200);
  assert.equal(f.app.store.get('tickets', linked.id).title, 'Keep my ticket');
});

test('Trash survives a full backup restore, legacy backups clear Trash, and forged deletion markers are rejected', async t => {
  const f = await fixture(t),
    ticket = await f.ticket();
  const before = (await f.request('/api/backups', {})).data;
  const legacy = (await f.request(`/api/backups/${before.id}/download`, undefined, 'GET')).data;
  delete legacy.data.trash;
  const rehash = backup => {
    backup.sha256 = createHash('sha256')
      .update(JSON.stringify({ createdAt: backup.createdAt, data: backup.data, files: backup.files }))
      .digest('hex');
    return backup;
  };
  rehash(legacy);
  const deleted = (await f.remove('projects', f.project.id)).data;
  const after = (await f.request('/api/backups', {})).data;
  const backup = (await f.request(`/api/backups/${after.id}/download`, undefined, 'GET')).data;
  assert.equal(backup.data.trash.length, 1);
  const invalid = structuredClone(backup);
  invalid.data.trash = [];
  assert.throws(() => validateBackup(rehash(invalid)), /Trash/);
  await f.restore(deleted.id);
  let preview = (await f.request('/api/backups/preview', { backup })).data;
  assert.equal((await f.request('/api/backups/restore', { token: preview.token, confirm: true })).status, 200);
  assert.equal(f.app.store.all('tickets').length, 0);
  assert.equal(f.app.store.all('trash').length, 1);
  preview = (await f.request('/api/backups/preview', { backup: legacy })).data;
  assert.equal((await f.request('/api/backups/restore', { token: preview.token, confirm: true })).status, 200);
  assert.equal(f.app.store.all('trash').length, 0);
  assert.equal(f.app.store.get('tickets', ticket.id).title, ticket.title);
});

test('deleted imported ideas retain iCloud receipts and cannot be recreated by replaying the source', async t => {
  const f = await fixture(t),
    folder = join(f.driveRoot, 'Peyton');
  await f.request('/api/icloud', { folder, inboxEnabled: true, backupsEnabled: false });
  const source = 'PEYTON-INBOX 1\nworkspace: Personal\nproject:\n\nRetain this import receipt';
  await writeFile(join(folder, 'Inbox', 'first.txt'), source);
  await f.request('/api/icloud/scan', {});
  const capture = f.app.store.all('captures')[0];
  await f.remove('captures', capture.id);
  await writeFile(join(folder, 'Inbox', 'copy.txt'), source);
  const report = (await f.request('/api/icloud/scan', {})).data;
  assert.equal(report.duplicates, 1);
  assert.equal(report.imported, 0);
  assert.equal(f.app.store.all('captures').length, 0);
  const reopened = createStore(join(f.directory, 'data'));
  assert.equal(reopened.all('captures', { includeDeleted: true }).length, 1);
  reopened.close();
});

test('active work and invalid CSRF block deletion and restore', async t => {
  let release;
  const f = await fixture(
    t,
    async () =>
      new Promise(resolve => {
        release = () => resolve(result);
      })
  );
  const ticket = await f.ticket();
  const capture = (await f.request('/api/captures', { workspace: 'personal', text: 'Deleted before run' })).data;
  const deleted = (await f.remove('captures', capture.id)).data;
  const preview = (await f.preview('tickets', ticket.id)).data;
  assert.equal(
    (await f.request(`/api/tickets/${ticket.id}`, { fingerprint: preview.fingerprint }, 'DELETE', 'invalid')).status,
    403
  );
  const run = (await f.request('/api/runs', { type: 'execute', ticketId: ticket.id })).data;
  assert.equal((await f.remove('projects', f.project.id)).status, 409);
  assert.equal((await f.restore(deleted.id)).status, 409);
  release();
  await f.wait(run.id);
});

test('individual run records can be hidden and restored without changing phase completion', async t => {
  const f = await fixture(t),
    ticket = await f.ticket();
  const run = (await f.request('/api/runs', { type: 'execute', ticketId: ticket.id })).data;
  await f.wait(run.id);
  const completed = f.app.store.get('tickets', ticket.id);
  const deleted = await f.remove('runs', run.id);
  assert.equal(deleted.status, 200);
  assert.equal(f.app.store.all('runs').length, 0);
  assert.deepEqual(f.app.store.get('tickets', ticket.id).phases, completed.phases);
  assert.equal((await f.restore(deleted.data.id)).status, 200);
  assert.equal(f.app.store.get('runs', run.id).result.summary, result.summary);
});
