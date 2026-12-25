import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rename, symlink, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renameSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createStore, id, now } from '../lib/store.mjs';
import { createBackups, validateBackup } from '../lib/backups.mjs';
import { createICloud, parseCloudCapture } from '../lib/icloud.mjs';
import { createApp } from '../server.mjs';

const idea = (workspace = 'Personal', content = 'Plan a weekend away', extra = '') =>
  `PEYTON-INBOX 1\nworkspace: ${workspace}\nproject: ${extra}\n\n${content}`;
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'peyton-icloud-'));
  const driveRoot = join(directory, 'Drive'),
    dataDir = join(directory, 'data'),
    folder = join(driveRoot, 'Peyton');
  await mkdir(driveRoot);
  const store = createStore(dataDir);
  let cloud;
  const backups = createBackups(store, dataDir, {
    onSaved: async meta => cloud.copyBackup(meta, await backups.read(meta.id))
  });
  cloud = createICloud({ store, dataDir, backups, driveRoot, settleMs: 0 });
  const configure = input => cloud.configure({ folder, inboxEnabled: true, backupsEnabled: false, ...input });
  t.after(async () => {
    await cloud.close();
    backups.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { directory, driveRoot, dataDir, folder, store, backups, cloud, configure };
}

test('text and JSON capture parsing preserve quotes, multiline ideas, explicit workspaces and optional stable IDs', () => {
  const raw = idea('Work', 'A "quoted" idea\nwith another line', 'Peyton');
  const parsed = parseCloudCapture(Buffer.from(raw.replaceAll('\n', '\r\n')), 'idea.txt');
  assert.equal(parsed.workspace, 'work');
  assert.equal(parsed.text, 'A "quoted" idea\nwith another line');
  const externalId = randomUUID();
  const json = parseCloudCapture(
    Buffer.from(
      JSON.stringify({
        format: 'peyton-inbox',
        version: 1,
        workspace: 'Work',
        text: parsed.text,
        project: 'Peyton',
        id: externalId
      })
    ),
    'idea.json'
  );
  assert.equal(json.fingerprint, parsed.fingerprint);
  assert.equal(json.key, `id:${externalId}`);
  for (const raw of [
    idea('unknown'),
    'just text',
    idea('Personal', ' '),
    idea('Work', 'x'.repeat(8001)),
    'PEYTON-INBOX 1\nworkspace: Work\nworkspace: Personal\n\nIdea'
  ])
    assert.throws(() => parseCloudCapture(Buffer.from(raw), 'idea.txt'));
  assert.throws(() => parseCloudCapture(Buffer.alloc(65537), 'idea.txt'), /64 KiB/);
  assert.throws(() => parseCloudCapture(Buffer.from('{"format":"peyton-inbox",'), 'idea.json'), /incomplete/);
  assert.throws(() => parseCloudCapture(Buffer.from([0xff, 0xfe]), 'idea.txt'), /UTF-8/);
});

test('Inbox imports new-project ideas without routing to existing projects and deduplicates copied files', async t => {
  const f = await fixture(t);
  await f.configure();
  f.store.put('projects', { id: id(), name: 'Peyton', workspace: 'work', brief: '', path: '', createdAt: now() });
  await writeFile(join(f.folder, 'Inbox', 'work.txt'), idea('Work', 'Review the next feature', 'Peyton'));
  await writeFile(join(f.folder, 'Inbox', 'personal.txt'), idea('Personal', 'Choose a destination', 'Peyton'));
  const report = await f.cloud.scan();
  assert.equal(report.imported, 2);
  assert.equal(report.errors.length, 0);
  const captures = f.store.all('captures');
  for (const capture of captures) {
    assert.equal(capture.projectId, null);
    assert.equal(capture.intent, 'project');
    assert.equal(capture.proposedProjectName, 'Peyton');
    assert.equal(capture.source.warning, '');
  }
  assert.equal(f.store.all('projects').length, 1);
  assert.equal(f.store.all('tickets').length, 0);
  assert.equal(f.store.all('runs').length, 0);
  assert.equal((await readdir(join(f.folder, 'Processed'))).length, 2);
  await writeFile(join(f.folder, 'Inbox', 'copied.txt'), idea('Work', 'Review the next feature', 'Peyton'));
  const again = await f.cloud.scan();
  assert.equal(again.imported, 0);
  assert.equal(again.duplicates, 1);
  assert.equal(f.store.all('captures').length, 2);
});

test('stable IDs reject edited replays and allow intentional separate ideas with identical text', async t => {
  const f = await fixture(t);
  await f.configure();
  const externalId = randomUUID();
  const raw = { format: 'peyton-inbox', version: 1, id: externalId, workspace: 'personal', text: 'Repeated idea' };
  await writeFile(join(f.folder, 'Inbox', 'a.json'), JSON.stringify(raw));
  assert.equal((await f.cloud.scan()).imported, 1);
  await writeFile(join(f.folder, 'Inbox', 'changed.json'), JSON.stringify({ ...raw, workspace: 'work' }));
  const changed = await f.cloud.scan();
  assert.equal(changed.imported, 0);
  assert.match(changed.errors[0].message, /different content/);
  await writeFile(join(f.folder, 'Inbox', 'b.json'), JSON.stringify({ ...raw, id: randomUUID() }));
  assert.equal((await f.cloud.scan()).imported, 1);
  assert.equal(f.store.all('captures').length, 2);
});

test('partial, malformed, oversized and unsafe files stay untouched and corrected files can be retried', async t => {
  const f = await fixture(t);
  await f.configure();
  const inbox = join(f.folder, 'Inbox');
  await writeFile(join(inbox, 'partial.json'), '{');
  await writeFile(join(inbox, 'large.txt'), 'x'.repeat(65537));
  await writeFile(join(f.directory, 'outside.txt'), idea());
  await symlink(join(f.directory, 'outside.txt'), join(inbox, 'unsafe.txt'));
  await mkdir(join(inbox, 'folder.txt'));
  await writeFile(join(inbox, '.pending.txt'), idea());
  await writeFile(join(inbox, '.phone.txt.icloud'), 'placeholder');
  const result = await f.cloud.scan();
  assert.equal(result.imported, 0);
  assert.equal(result.errors.length, 4);
  assert.equal(result.deferred, 1);
  assert.equal(await readFile(join(f.directory, 'outside.txt'), 'utf8'), idea());
  await writeFile(
    join(inbox, 'partial.json'),
    JSON.stringify({ format: 'peyton-inbox', version: 1, workspace: 'personal', text: 'Corrected idea' })
  );
  assert.equal((await f.cloud.scan()).imported, 1);
  assert.equal((await readdir(join(f.folder, 'Processed'))).length, 1);
});

test('configuration rejects paths outside the drive and symlink folders; disabling preserves files', async t => {
  const f = await fixture(t);
  await assert.rejects(f.configure({ folder: f.directory }), /inside iCloud/);
  await assert.rejects(f.configure({ folder: f.driveRoot }), /inside iCloud/);
  await symlink(f.directory, join(f.driveRoot, 'linked'));
  await assert.rejects(f.configure({ folder: join(f.driveRoot, 'linked', 'Peyton') }), /symbolic links/);
  await f.configure();
  await writeFile(join(f.folder, 'Inbox', 'keep.txt'), idea());
  await f.configure({ inboxEnabled: false });
  await assert.rejects(f.cloud.scan(), /Enable/);
  assert.equal(await readFile(join(f.folder, 'Inbox', 'keep.txt'), 'utf8'), idea());
});

test('backups are valid standalone copies, local credentials/settings stay local, and daily backup is not duplicated', async t => {
  const f = await fixture(t);
  await f.configure({ backupsEnabled: true });
  await writeFile(join(f.dataDir, 'connections.private.json'), 'NEVER COPY THIS SECRET');
  await writeFile(join(f.folder, 'Inbox', 'idea.txt'), idea());
  await f.cloud.tick();
  assert.equal(f.store.all('captures').length, 1);
  const names = await readdir(join(f.folder, 'Backups'));
  assert.equal(names.length, 1);
  assert.match(names[0], /\.peyton-backup\.json$/);
  const raw = await readFile(join(f.folder, 'Backups', names[0]), 'utf8');
  const backup = validateBackup(JSON.parse(raw));
  assert.equal(backup.data.captures.length, 1);
  assert.equal(backup.data.local_settings, undefined);
  assert.ok(!raw.includes('NEVER COPY'));
  assert.equal((await stat(join(f.folder, 'Backups', names[0]))).mode & 0o777, 0o600);
  assert.equal(f.cloud.status().lastBackup.state, 'saved_to_drive');
  await f.cloud.tick();
  assert.equal((await readdir(join(f.folder, 'Backups'))).length, 1);
  const manual = await f.backups.save();
  assert.equal(manual.icloud.state, 'saved_to_drive');
  assert.equal((await readdir(join(f.folder, 'Backups'))).length, 2);
  const preview = f.backups.preview(backup);
  await f.backups.restore(preview.token);
  assert.equal(f.cloud.status().backupsEnabled, true);
  await writeFile(join(f.folder, 'Inbox', 'replay.txt'), idea());
  assert.equal((await f.cloud.scan()).duplicates, 1, 'Import receipts survive backup restoration');
});

test('unavailable iCloud leaves local backups safe and reports copy failure without claiming upload', async t => {
  const f = await fixture(t);
  await f.configure({ backupsEnabled: true });
  await rename(f.driveRoot, f.driveRoot + '-unavailable');
  const backup = await f.backups.save();
  assert.equal(backup.icloud.state, 'failed');
  validateBackup(JSON.parse(await f.backups.read(backup.id)));
  assert.equal(f.cloud.status().lastBackup.state, 'failed');
  await rename(f.driveRoot + '-unavailable', f.driveRoot);
  assert.equal((await f.cloud.backupNow()).icloud.state, 'saved_to_drive');
});

test('new servers retain iCloud settings and receipt deduplication without importing processed files', async t => {
  const f = await fixture(t);
  await f.configure();
  await writeFile(join(f.folder, 'Inbox', 'idea.txt'), idea());
  await f.cloud.scan();
  const reopened = createICloud({
    store: f.store,
    dataDir: f.dataDir,
    backups: f.backups,
    driveRoot: f.driveRoot,
    settleMs: 0
  });
  assert.equal(reopened.status().inboxEnabled, true);
  await writeFile(join(f.folder, 'Inbox', 'copy.txt'), idea());
  assert.equal((await reopened.scan()).duplicates, 1);
  await reopened.close();
  assert.equal(f.store.all('captures').length, 1);
});

test('HTTP iCloud settings and scans require CSRF and defer during active AI work', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'peyton-icloud-http-'));
  const driveRoot = join(directory, 'Drive');
  await mkdir(driveRoot);
  let release;
  const worker = async () =>
    new Promise(resolve => {
      release = () => resolve({ outcome: 'completed', summary: 'Test completed', deliverables: [], questions: [] });
    });
  const app = createApp({
    dataDir: join(directory, 'data'),
    cloudOptions: { driveRoot, settleMs: 0 },
    connectionOptions: { env: {} },
    checkCodex: async () => ({ available: true }),
    workers: { codex: worker, deepseek: worker }
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${app.server.address().port}`,
    state = await (await fetch(url + '/api/state')).json();
  const request = async (path, body, token = state.csrf) =>
    fetch(url + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Peyton-Token': token },
      body: JSON.stringify(body)
    });
  t.after(async () => {
    release?.();
    await app.close();
    await rm(directory, { recursive: true, force: true });
  });
  const config = { folder: join(driveRoot, 'Peyton'), inboxEnabled: true, backupsEnabled: false };
  assert.equal((await request('/api/icloud', config, 'wrong')).status, 403);
  assert.equal((await request('/api/icloud', config)).status, 200);
  const project = await (await request('/api/projects', { name: 'Test', workspace: 'work' })).json();
  const ticket = await (
    await request('/api/tickets', { projectId: project.id, title: 'Test', requirements: 'Test', acceptance: 'Test' })
  ).json();
  await request('/api/runs', { type: 'execute', ticketId: ticket.id });
  assert.equal((await request('/api/icloud/scan', {})).status, 409);
  assert.equal((await request('/api/icloud', config)).status, 409);
  const template = await fetch(url + '/api/icloud/template');
  assert.equal(template.status, 200);
  assert.match(await template.text(), /PEYTON-INBOX 1/);
});

test('an archive failure retains the committed receipt and retries without duplicating the idea', async t => {
  const f = await fixture(t);
  await f.configure();
  await writeFile(join(f.folder, 'Inbox', 'idea.txt'), idea());
  const original = f.store.put;
  f.store.put = (table, record) => {
    const result = original(table, record);
    if (table === 'captures') renameSync(join(f.folder, 'Processed'), join(f.folder, 'ArchiveTemporarilyUnavailable'));
    return result;
  };
  const first = await f.cloud.scan();
  assert.equal(first.imported, 1);
  assert.equal(first.errors.length, 1);
  assert.equal((await readdir(join(f.folder, 'Inbox'))).length, 1);
  f.store.put = original;
  await rename(join(f.folder, 'ArchiveTemporarilyUnavailable'), join(f.folder, 'Processed'));
  const retried = await f.cloud.scan();
  assert.equal(retried.duplicates, 1);
  assert.equal(retried.errors.length, 0);
  assert.equal(f.store.all('captures').length, 1);
});

test('a successful inbox scan does not erase an outstanding scheduled backup failure', async t => {
  const f = await fixture(t);
  await f.configure({ backupsEnabled: true });
  const save = f.backups.save;
  f.backups.save = async () => {
    throw new Error('test disk failure');
  };
  await f.cloud.tick();
  assert.match(f.cloud.status().error, /Automatic backup failed/);
  await f.cloud.scan();
  assert.match(f.cloud.status().error, /Automatic backup failed/);
  f.backups.save = save;
  await f.cloud.backupNow();
  assert.equal(f.cloud.status().error, '');
});
