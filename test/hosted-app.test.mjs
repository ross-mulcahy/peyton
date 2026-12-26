import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as wait } from 'node:timers/promises';
import { createStore } from '../lib/store.mjs';
import { treeFingerprint, scanFolder } from '../lib/ticket-workspace.mjs';
import { syncSite } from '../lib/hosted-sync.mjs';
import { request } from 'node:http';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { chmod, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { initializeSite, openSite, restoreSite } from '../lib/hosted-app.mjs';
import { serveSite } from '../lib/hosted-server.mjs';
import { temporaryWorkspace } from './temporary-workspace.mjs';

const origin = 'https://notes.example.test';
const authority = new URL(origin).host;
async function fixture(t) {
  const { dir, cleanup } = await temporaryWorkspace(t, 'peyton-site-');
  const data = join(dir, 'site'),
    web = join(dir, 'web');
  await mkdir(web);
  const index = join(web, 'index.html');
  await writeFile(index, '<main>Notes</main>');
  initializeSite(data, origin, 25000);
  const site = openSite(data);
  cleanup.defer(() => site.close());
  return { dir, cleanup, data, site, web, index };
}

async function start(f) {
  const host = openSite(f.data);
  f.cleanup.defer(() => host.close());
  const server = await serveSite(host, 0);
  f.cleanup.defer(async () => {
    server.close();
    await once(server, 'close');
  });
  assert.equal(server.address().address, '127.0.0.1');
  return async (path, { method = 'GET', headers = {}, body = undefined } = {}) => {
    const req = request({
      host: '127.0.0.1',
      port: server.address().port,
      path,
      method,
      headers: { host: authority, 'content-type': 'application/json', ...headers }
    });
    req.end(body === undefined ? undefined : JSON.stringify(body));
    const [res] = await once(req, 'response');
    const chunks = [];
    for await (const chunk of res) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString();
    return { status: res.statusCode, headers: res.headers, text, json: () => JSON.parse(text) };
  };
}

test('loopback host binds a single HTTPS origin, enforces browser roles and survives a live switch', async t => {
  const f = await fixture(t);
  const { site, index, web } = f;
  const first = await site.activate(web);
  await assert.rejects(site.activate(), /No previous release/);
  const send = await start(f);
  assert.equal((await send('/')).text, '<main>Notes</main>');
  assert.equal((await send('/api/health')).json().release, first);
  assert.equal((await send('/api/records')).status, 401);
  assert.equal(
    (await send('/api/state', { headers: { 'X-Workspace': await readFile(join(f.data, 'owner.key'), 'utf8') } }))
      .status,
    401
  );
  assert.equal((await send('/', { headers: { host: 'wrong.test' } })).status, 403);
  assert.equal((await send('/owner.key')).status, 404);
  assert.equal((await send('/site.sqlite')).status, 404);
  assert.match((await send('/_peyton')).text, /\/api\/unlock/);
  const unlock = (code, from = origin) =>
    send('/api/unlock', { method: 'POST', headers: { origin: from }, body: { code } });
  const { code } = await site.admin('session', {});
  assert.equal((await unlock(code, 'https://wrong.test')).status, 403);
  const response = await unlock(code);
  assert.equal(response.status, 200);
  assert.match(response.headers['set-cookie'][0], /Secure; HttpOnly; SameSite=Strict/);
  assert.equal((await unlock(code)).status, 401);
  const owner = { cookie: response.headers['set-cookie'][0].split(';')[0], origin, 'X-Workspace': 'c'.repeat(64) };
  const { code: invite, member } = await site.admin('members', { action: 'invite', role: 'viewer', name: 'Observer' });
  const viewer = { cookie: (await unlock(invite)).headers['set-cookie'][0].split(';')[0], origin };
  assert.equal((await send('/api/observations')).status, 401);
  assert.deepEqual((await send('/api/observations', { headers: viewer })).json(), { enabled: false });
  assert.equal((await send('/api/observations', { method: 'POST', headers: owner })).status, 405);
  const row = '/api/records/notes/id1';
  const create = { revision: 0, data: { subject: 'First' } };
  const put = (headers, path = row, body = create) => send(path, { method: 'PUT', headers, body });
  assert.equal((await put(viewer)).status, 403);
  assert.equal((await put({ cookie: owner.cookie })).status, 403);
  assert.equal((await put(owner)).status, 200);
  assert.equal((await put(owner)).status, 409);
  assert.equal((await put(owner, '/api/state')).status, 200);
  assert.equal((await send('/api/records', { headers: viewer })).json().capacity, 25000);
  await writeFile(index, '<main>Feedback</main>');
  const second = await site.activate(web);
  assert.notEqual(first, second);
  assert.equal((await send('/')).text, '<main>Feedback</main>');
  assert.equal(await site.activate(web), second);
  assert.equal(await site.activate(), first);
  assert.equal((await send('/')).text, '<main>Notes</main>');
  assert.deepEqual((await send(row, { headers: viewer })).json().data, create.data);
  assert.equal((await send('/api/state', { headers: owner })).json().revision, 1);
  await site.admin('members', { action: 'revoke', id: member.id });
  assert.equal((await send(row, { headers: viewer })).status, 401);
  assert.equal((await send('/api/members', { headers: owner })).status, 401);
  await symlink(index, join(web, 'copy.html'));
  await assert.rejects(site.activate(web), /links/);
  assert.equal((await send('/api/health')).json().release, first);
});

test('online snapshot restores SQL history, assets and >1024 rows without restoring grants or overwriting data', async t => {
  const f = await fixture(t);
  const { site, web, dir, data } = f;
  const active = await site.activate(web);
  const { code } = await site.admin('session', {});
  await site.admin('members', { action: 'invite', name: 'Member', role: 'editor' });
  const grant = await site.current().handle(
    new Request(origin + '/api/unlock', {
      method: 'POST',
      headers: { origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code })
    })
  );
  const cookie = grant.headers.get('Set-Cookie').split(';')[0];
  const send = (instance, path, body) =>
    instance.current().handle(
      new Request(origin + '/api/' + path, {
        method: body ? 'PUT' : 'GET',
        headers: { cookie, origin, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined
      })
    );
  const db = new DatabaseSync(join(data, 'site.sqlite'));
  try {
    db.exec('BEGIN');
    const s = db.prepare(`INSERT INTO wp_peyton_records
      SELECT owner, ?, '6e6f746573', ?, 1, 0, 'e30=', 'data' FROM site WHERE id=1`);
    for (let i = 0; i < 1024; i++) s.run(i, Buffer.from('n' + i).toString('hex'));
    db.exec('COMMIT');
  } finally {
    db.close();
  }
  const row = 'records/notes/test';
  const change = revision => ({ revision, data: { title: 'Note ' + revision } });
  for (const path of [row, 'state']) {
    assert.equal((await send(site, path, change(0))).status, 200);
    assert.equal((await send(site, path, change(1))).status, 200);
  }
  const folder = join(dir, 'backup'),
    target = join(dir, 'restored');
  await site.backup(folder);
  await assert.rejects(readFile(join(folder, 'owner.key')), { code: 'ENOENT' });
  await assert.rejects(restoreSite(folder, data), { code: 'EEXIST' });
  await send(site, 'state', change(2));
  await restoreSite(folder, target);
  const restored = openSite(target);
  f.cleanup.defer(() => restored.close());
  assert.equal(restored.current().hash, active);
  assert.equal((await restored.status()).used, 1025);
  assert.equal((await send(restored, row)).status, 401);
  assert.equal((await restored.admin('members')).members.length, 0);
  assert.equal((await restored.admin('state?revision=1')).data.title, 'Note 0');
  assert.equal((await restored.admin(row)).data.title, 'Note 1');
  assert.equal((await restored.status()).revision, 2);
  assert.equal((await site.status()).revision, 3);
});

test('invalid configuration and missing, unsafe or swapped private inputs fail closed', async t => {
  const { dir, site, data } = await fixture(t);
  const other = join(dir, 'other');
  for (const url of ['http://example.test', origin + '/admin', 'https://me:password@example.test', origin + '?foo'])
    assert.throws(() => initializeSite(other, url));
  for (const capacity of [0, 1023, 5000.1, 100001, Infinity])
    assert.throws(() => initializeSite(other, origin, capacity));
  assert.throws(() => site.current(), /Deploy/);
  assert.throws(() => openSite(other));
  initializeSite(other, origin);
  await chmod(other, 0o755);
  assert.throws(() => openSite(other), /private/);
  await chmod(other, 0o700);
  await writeFile(join(other, 'owner.key'), await readFile(join(data, 'owner.key')));
  assert.throws(() => openSite(other), /does not match/);
});

test('automatic sync verifies a Personal delivery and linear feedback, pauses on rollback and rejects changed or ambiguous input', async t => {
  const f = await fixture(t);
  const { site, dir, cleanup } = f;
  const store = createStore(join(dir, 'data'));
  cleanup.defer(() => store.close());
  async function add(parent = null, workspace = 'personal') {
    const id = randomUUID();
    const path = join(dir, 'builds', id, 'Build');
    await mkdir(join(path, 'web'), { recursive: true });
    const file = join(path, 'web', 'index.html');
    const page = '<main>' + id + '</main>';
    await writeFile(file, page);
    const hash = treeFingerprint(await scanFolder(path, { goal: true }));
    const project = {
      id,
      workspace,
      goalWeb: true,
      goalProject: true,
      goalApi: true,
      goalPersistent: true,
      goalSelfHosted: true,
      previousProjectId: parent?.id,
      initialTree: parent?.hash
    };
    const mission = {
      id: 'autopilot:' + id,
      projectId: id,
      runId: randomUUID(),
      status: 'finished',
      delivery: {
        path,
        hash,
        tests: { status: 'observed', count: 8 },
        viewports: ['desktop', 'mobile'],
        receipts: [{ tree: hash }]
      }
    };
    store.put('projects', project);
    store.put('local_settings', mission);
    return { project, mission, id, file, page, hash };
  }
  const work = await add(null, 'work');
  await assert.rejects(syncSite(site, work.id, dir), /continuous/);
  const first = await add();
  const sync = () => syncSite(site, first.id, dir);
  for (const ineligible of [
    { goalSelfHosted: false },
    { goalPersistent: false },
    { goalApi: false },
    { goalCloud: true },
    { restoredAt: '2026-01-01' }
  ]) {
    store.put('projects', { ...first.project, ...ineligible });
    await assert.rejects(sync(), /continuous/);
  }
  store.put('projects', first.project);
  store.put('local_settings', { ...first.mission, status: 'running' });
  assert.deepEqual(await sync(), { waiting: true });
  assert.equal((await site.status()).active, null);
  const served = await start(f);
  assert.equal((await served('/')).status, 503);
  assert.equal((await served('/api/health')).status, 503);
  assert.throws(() => site.current(), /Deploy/);
  store.put('local_settings', first.mission);
  const release = await sync();
  assert.equal((await served('/api/health')).json().release, release);
  assert.equal((await served('/')).text, first.page);
  assert.equal(site.current().hash, release);
  assert.deepEqual(await sync(), { unchanged: true });
  const local = await add(first);
  store.put('projects', { ...local.project, goalSelfHosted: false });
  assert.deepEqual(await sync(), { unchanged: true });
  const next = await add(first);
  await assert.rejects(syncSite(site, next.id, dir), /continuous/);
  const tamper = {
    ...site,
    publish: async (...args) => {
      await writeFile(next.file, 'changed after capture');
      return site.publish(...args);
    }
  };
  await assert.rejects(syncSite(tamper, first.id, dir), /changed/);
  assert.equal(site.current().hash, release);
  await writeFile(next.file, next.page);
  const second = await sync();
  assert.notEqual(second, release);
  assert.equal(await site.activate(), release);
  assert.deepEqual(await sync(), { paused: true });
  assert.equal(site.current().hash, release);
  assert.equal(await site.activate(), second);
  await add(first);
  await assert.rejects(sync(), /continuous/);
  assert.equal(site.current().hash, second);
});

test('auto slots claim distinct future Personal self-hosted roots across timer processes and preserve failed claims', async t => {
  const { site, dir, cleanup } = await fixture(t);
  const store = createStore(join(dir, 'data'));
  cleanup.defer(() => store.close());
  function add(attributes = {}) {
    const id = randomUUID();
    const project = {
      id,
      workspace: 'personal',
      goalProject: true,
      goalWeb: true,
      goalApi: true,
      goalPersistent: true,
      goalSelfHosted: true,
      createdAt: new Date().toISOString(),
      ...attributes
    };
    store.put('projects', project);
    return project;
  }
  function slot(name) {
    const path = join(dir, name);
    initializeSite(path, 'https://' + name + '.example.test');
    const opened = openSite(path);
    cleanup.defer(() => opened.close());
    return opened;
  }
  async function finish(project, status = 'finished') {
    const { id } = project;
    const path = join(dir, 'builds', id, 'Build');
    await mkdir(join(path, 'web'), { recursive: true });
    await writeFile(join(path, 'web', 'index.html'), '<main>' + id + '</main>');
    const hash = treeFingerprint(await scanFolder(path, { goal: true }));
    store.put('local_settings', {
      id: 'autopilot:' + id,
      projectId: id,
      runId: randomUUID(),
      status,
      delivery: {
        path,
        hash,
        tests: { status: 'observed', count: 1 },
        viewports: ['desktop', 'mobile'],
        receipts: [{ tree: hash }]
      }
    });
    return project;
  }
  const peer = slot('second');
  await finish(add());
  const slots = [site, peer];
  for (const entry of slots) assert.deepEqual(await syncSite(entry, 'auto', dir), { waiting: true });
  await wait(5);
  for (const attributes of [
    { goalCloud: true },
    { goalSelfHosted: false },
    { workspace: 'work' },
    { previousProjectId: randomUUID() },
    { restoredAt: 'yes' },
    { deletedAt: 'yes' },
    { createdAt: '2020-01-01' }
  ])
    await finish(add(attributes));
  for (const state of ['running', 'failed', 'cancelled']) await finish(add(), state);
  const incomplete = add();
  store.put('local_settings', { id: 'autopilot:' + incomplete.id, projectId: incomplete.id, status: 'finished' });
  assert.deepEqual(await syncSite(site, 'auto', dir), { waiting: true });
  assert.equal(JSON.parse(site.pointer().binding).rootId, null);
  const first = await finish(add());
  const concurrent = () =>
    Promise.all(
      slots.map(entry =>
        promisify(execFile)(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            `
    import {openSite} from './lib/hosted-app.mjs';
    import {syncSite} from './lib/hosted-sync.mjs';
    const site=openSite(process.argv[1]);
    try { await syncSite(site,'auto',process.argv[2]); } finally { site.close(); }
  `,
            entry.dir,
            dir
          ],
          { cwd: new URL('../', import.meta.url), timeout: 20000 }
        )
      )
    );
  await concurrent();
  const claimed = entry => JSON.parse(entry.pointer().binding).rootId;
  assert.deepEqual(new Set(slots.map(claimed)), new Set([first.id, null]));
  const owner = slots.find(entry => claimed(entry));
  await assert.rejects(syncSite(slot('duplicate'), first.id, dir), /already bound/);
  const second = await finish(add());
  await concurrent();
  assert.deepEqual(new Set(slots.map(claimed)), new Set([first.id, second.id]));
  store.put('projects', { ...first, deletedAt: 'deleted' });
  await finish(add());
  await assert.rejects(syncSite(owner, 'auto', dir), /continuous/);
  assert.equal(claimed(owner), first.id);
  const backup = join(dir, 'backup');
  await owner.backup(backup);
  const restored = join(dir, 'recovered');
  await restoreSite(backup, restored);
  const recovered = openSite(restored);
  cleanup.defer(() => recovered.close());
  assert.equal(claimed(recovered), first.id);
  await assert.rejects(syncSite(recovered, 'auto', dir), /continuous/);
});

test('automatic registration rejects a linked registry without writing to its target', async t => {
  const { site, dir, cleanup } = await fixture(t);
  const store = createStore(join(dir, 'data'));
  cleanup.defer(() => store.close());
  const folder = join(dir, '.bindings');
  await mkdir(folder, { mode: 0o700 });
  const target = join(dir, 'empty');
  await writeFile(target, '', { mode: 0o600 });
  await symlink(target, join(folder, 'sites.sqlite'));
  await assert.rejects(syncSite(site, 'auto', dir), /continuous/);
  assert.equal((await readFile(target)).length, 0);
});
