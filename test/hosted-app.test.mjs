import { saveOutcome } from '../lib/hosted-outcomes.mjs';
import { createGoalCare } from '../lib/goal-care.mjs';
import { recoveryReports } from '../lib/guest-sites.mjs';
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
import { recoverSite } from '../lib/hosted-recovery.mjs';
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
  f.port = server.address().port;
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

async function boundFixture(t) {
  const f = await fixture(t);
  const { dir, cleanup } = f;
  const store = createStore(join(dir, 'data'));
  cleanup.defer(() => store.close());
  async function add(parent = null, workspace = 'personal', content = null, fields = null) {
    const id = randomUUID();
    const path = join(dir, 'builds', id, 'Build');
    await mkdir(join(path, 'web'), { recursive: true });
    const file = join(path, 'web', 'index.html');
    const page = content ?? '<main>' + id + '</main>';
    await writeFile(file, page);
    if (fields)
      await writeFile(join(path, 'web', 'peyton.records.json'), JSON.stringify({ version: 1, collections: fields }));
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
  return { ...f, store, add };
}

test('automatic sync verifies a Personal delivery and linear feedback, pauses on rollback and rejects changed or ambiguous input', async t => {
  const f = await boundFixture(t);
  const { site, dir, store, add } = f;
  const work = await add(null, 'work');
  await assert.rejects(syncSite(site, work.id, dir), /continuous/);
  const first = await add();
  const sync = () => syncSite(site, first.id, dir);
  for (const ineligible of [
    { goalSelfHosted: false },
    { goalHandedOff: true },
    { goalPersistent: false },
    { goalApi: false },
    { goalCloud: true },
    { restoredAt: '2026-01-01' }
  ]) {
    store.put('projects', { ...first.project, ...ineligible });
    await assert.rejects(sync(), /continuous/);
  }
  // A named slot may bind a verified import. Unassigned slots must ignore it.
  store.put('projects', { ...first.project, goalImported: true });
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
    { goalImported: true },
    { goalHandedOff: true },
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

test('recovery survives a restart and an intervening rollout, retains the proven release, and requires a distinct verified repair', async t => {
  const f = await boundFixture(t);
  const { site, dir, add } = f;
  const served = await start(f);
  const first = await add();
  const sync = () => syncSite(site, first.id, dir);
  const monitor = async inspect => {
    const db = openSite(f.data);
    try {
      return await recoverSite(db, f.port, { inspect });
    } finally {
      await db.close();
    }
  };
  assert.equal((await monitor()).status, 'waiting');
  const good = await sync();
  assert.equal((await monitor(async () => null)).proved, good);
  const { code } = await site.admin('session', {});
  const auth = await served('/api/unlock', { method: 'POST', headers: { origin }, body: { code } });
  const headers = { cookie: auth.headers['set-cookie'][0].split(';')[0], origin };
  const row = '/api/records/notes/backup';
  const data = { days: 7 };
  assert.equal((await served(row, { method: 'PUT', headers, body: { revision: 0, data } })).status, 200);

  const intermediate = await add(first);
  await sync();
  const next = await add(intermediate);
  const broken = await sync();
  assert.equal(site.pointer().previous, good);
  const inspect = async release => (release.hash === broken ? 'javascript' : null);
  // A defect can appear after a release initially passed monitoring.
  assert.equal((await monitor(async () => null)).proved, broken);
  assert.equal((await monitor(inspect)).status, 'suspect');
  assert.equal(site.pointer().active, broken);
  const result = await monitor(inspect);
  assert.equal(result.status, 'rolled_back');
  const incident = recoveryReports(dir).get(first.id);
  assert.equal(incident.status, 'rolled_back');
  assert.equal(incident.id, next.id);
  assert.equal(incident.hash, next.hash);
  assert.equal(incident.defect, 'javascript');
  const launched = [];
  const care = createGoalCare(
    { store: f.store, hasActive: () => false, queue: { preferences: () => ({ paused: false }) } },
    {
      readSites: () => recoveryReports(dir),
      launch: async (app, input, reserve) => {
        reserve(randomUUID());
        launched.push(input);
      }
    }
  );
  care.configure({ projectId: next.id, enabled: true });
  await care.tick();
  await care.tick();
  assert.equal(launched.length, 1);
  assert.equal(launched[0].previousProjectId, next.id);
  assert.match(launched[0].goal, /uncaught JavaScript/);
  assert.equal(care.snapshot()[next.id].incidentRemaining, 0);
  assert.equal(care.snapshot()[next.id].remaining, 1);
  assert.ok(care.snapshot()[next.id].history.some(e => e.detail.includes('rolled back')));
  await care.close();
  assert.equal(incident.runId, next.mission.runId);
  assert.equal(recoveryReports(dir, Date.now() + 360000).size, 0);
  assert.equal(result.failed, broken);
  assert.equal(result.active, good);
  assert.equal((await served('/api/health')).json().release, good);
  assert.equal((await served('/')).text, first.page);
  assert.deepEqual((await served(row, { headers })).json().data, data);
  assert.equal(JSON.parse(site.pointer().tracking).id, next.id);
  assert.deepEqual(await sync(), { paused: true });
  assert.equal((await monitor(inspect)).failed, broken);
  assert.equal(recoveryReports(dir).get(first.id).status, 'rolled_back');
  const duplicate = await add(next, 'personal', next.page);
  await assert.rejects(sync(), /corrected/);
  const faulty = await add(duplicate);
  assert.deepEqual(await sync(), { staged: true });
  const staged = site.protection().candidate.release;
  assert.equal(site.pointer().active, good);
  await monitor(async release => (release.hash === staged ? 'javascript' : null));
  assert.deepEqual(await sync(), { held: true });
  assert.equal(recoveryReports(dir).get(first.id).phase, 'held');
  assert.equal(site.pointer().active, good);
  const fix = await add(faulty);
  assert.deepEqual(await sync(), { staged: true });
  assert.equal(recoveryReports(dir).get(first.id).phase, 'verifying');
  assert.deepEqual(await sync(), { staged: true });
  assert.equal((await monitor(inspect)).candidate.state, 'passed');
  const updated = await sync();
  assert.equal(typeof updated, 'string');
  assert.notEqual(updated, good);
  assert.equal(site.pointer().previous, good);
  assert.equal(JSON.parse(site.pointer().tracking).id, fix.id);
  assert.equal((await monitor(inspect)).failed, null);
  assert.equal(recoveryReports(dir).get(first.id).status, 'waiting');
  assert.equal(
    (
      await monitor(async () => {
        throw Error('offline');
      })
    ).status,
    'unavailable'
  );
  assert.equal((await monitor(inspect)).confirmations, 1);
  assert.equal(recoveryReports(dir).get(first.id).phase, 'verifying');
  assert.equal((await monitor(inspect)).confirmations, 2);
  assert.equal(recoveryReports(dir).get(first.id).phase, 'resolved');
  assert.deepEqual((await served(row, { headers })).json().data, data);
  await add(fix, 'personal', next.page);
  await assert.rejects(sync(), /corrected/);
});

test('a correction without a fallback needs a sandbox pass, current delivery and available host across restarts', async t => {
  const f = await boundFixture(t);
  const { site, dir, add } = f;
  await start(f);
  const bad = await add();
  const sync = () => syncSite(site, bad.id, dir);
  const active = await sync();
  const inspect = async release => (release.hash === active ? 'empty_page' : null);
  const check = async (probe = inspect) => {
    const timer = openSite(f.data);
    try {
      return await recoverSite(timer, f.port, { inspect: probe });
    } finally {
      await timer.close();
    }
  };
  await check();
  assert.equal((await check()).status, 'blocked');
  const fix = await add(bad);
  assert.deepEqual(await sync(), { staged: true });
  assert.equal((await check()).candidate.state, 'passed');
  const snapshot = join(dir, 'private-snapshot');
  await site.backup(snapshot);
  const db = new DatabaseSync(join(snapshot, 'site.sqlite'), { readOnly: true });
  try {
    assert.deepEqual(
      db
        .prepare('SELECT hash FROM releases')
        .all()
        .map(row => row.hash),
      [active]
    );
  } finally {
    db.close();
  }
  await writeFile(fix.file, '<main>unreviewed</main>');
  await assert.rejects(sync());
  await writeFile(fix.file, fix.page);
  await check(async () => {
    throw Error('offline');
  });
  assert.deepEqual(await sync(), { waiting: true });
  assert.equal(site.pointer().active, active);
  await check();
  assert.deepEqual(await sync(), { waiting: true });
  await check();
  const hash = await sync();
  assert.equal(hash, site.pointer().active);
  assert.notEqual(hash, active);
  assert.equal((await check()).confirmations, 1);
  assert.equal((await check()).confirmations, 2);
  assert.equal(recoveryReports(dir).get(bad.id).phase, 'resolved');
});

test('outages, failed fallback and concurrent changes cannot promote a different release', async t => {
  const f = await fixture(t);
  const { site, web, index } = f;
  await start(f);
  const run = inspect => recoverSite(site, f.port, { inspect });
  await assert.rejects(recoverSite(site, 4311), /Invalid site port/);
  const good = await site.activate(web);
  assert.equal((await run(async () => null)).status, 'healthy');
  await writeFile(index, '<main>Candidate</main>');
  const bad = await site.activate(web);
  const inspect = async release => (release.hash === bad ? 'empty_page' : null);
  assert.equal((await run(inspect)).status, 'suspect');
  const other = await fixture(t);
  await start(other);
  assert.equal((await recoverSite(site, other.port, { inspect })).status, 'unavailable');
  assert.equal((await run(inspect)).status, 'suspect');
  assert.equal(
    (
      await run(async () => {
        throw Error('private probe diagnostics');
      })
    ).status,
    'unavailable'
  );
  assert.equal((await run(inspect)).failures, 1);
  assert.equal((await run(async () => 'empty_page')).status, 'blocked');
  assert.equal(site.pointer().active, bad);
  const stale = await run(async release => {
    if (release.hash === good) {
      await site.activate();
      await site.activate();
    }
    return inspect(release);
  });
  assert.equal(stale.status, 'changed');
  assert.equal(site.pointer().active, bad);
  assert.equal((await run(inspect)).status, 'suspect');
  assert.equal((await run(inspect)).status, 'blocked');
  assert.equal(site.pointer().active, bad);
  assert.ok(!JSON.stringify(site.protection()).includes('private'));
});

test('unknown predecessor does not qualify and simultaneous checks cannot double-count', async t => {
  const f = await fixture(t);
  const { site, web, index } = f;
  await start(f);
  await site.activate(web);
  await writeFile(index, '<main>New</main>');
  const hash = await site.activate(web);
  const sample = () => recoverSite(site, f.port, { inspect: async () => 'javascript' });
  const both = await Promise.all([sample(), sample()]);
  assert.deepEqual(both.map(s => s.status).sort(), ['changed', 'suspect']);
  assert.equal((await sample()).status, 'blocked');
  assert.equal(site.pointer().active, hash);
});

test('healthy managed releases measure authenticated saves without exposing application or session data', async t => {
  const f = await boundFixture(t);
  const { site, dir, add, data } = f;
  let served = await start(f);
  const first = await add();
  const sync = () => syncSite(site, first.id, dir);
  const monitor = () => recoverSite(site, f.port, { inspect: async () => null });
  const report = () => recoveryReports(dir).get(first.id);
  const release = await sync();
  await monitor();
  const { code } = await site.admin('session', {});
  const auth = await served('/api/unlock', { method: 'POST', headers: { origin }, body: { code } });
  const headers = { cookie: auth.headers['set-cookie'][0].split(';')[0], origin };
  const row = '/api/records/private-topic/private-item';
  const save = (revision, path = row) =>
    served(path, { method: 'PUT', headers, body: { revision, data: { value: 'private-value' } } });
  assert.equal(
    (await served(row, { method: 'PUT', headers: { origin }, body: { revision: 0, data: {} } })).status,
    401
  );
  assert.equal((await served(row, { method: 'PUT', headers, body: {} })).status, 400);
  assert.equal((await served('/api/access', { headers })).status, 200);
  assert.equal((await save(0, '/api/state')).status, 200);
  assert.equal((await save(0)).status, 200);
  assert.equal((await save(1)).status, 200);
  assert.equal((await save(0)).status, 409);
  assert.equal((await save(0)).status, 409);
  const baseline = { attempts: 5, succeeded: 3, conflicts: 2, days: 1 };
  assert.deepEqual(report().outcome, {
    metric: 'saveSuccess',
    current: baseline,
    previous: null,
    changePp: null,
    signal: 'insufficient'
  });
  const delayed = site.observeSave(release);
  const next = await add(first);
  await sync();
  delayed(200);
  assert.equal(report(), undefined);
  await monitor();
  assert.equal(report().hash, next.hash);
  assert.equal(report().outcome.previousHash, first.hash);
  assert.deepEqual(report().outcome.previous, baseline);
  served = await start(f);
  for (let n = 2; n < 6; n++) assert.equal((await save(n)).status, 200);
  assert.equal(report().outcome.signal, 'insufficient');
  assert.equal(
    (
      await served(row, {
        method: 'DELETE',
        headers: { ...headers, 'content-length': Buffer.byteLength(JSON.stringify({ revision: 6 })) },
        body: { revision: 6 }
      })
    ).status,
    200
  );
  assert.deepEqual(report().outcome, {
    metric: 'saveSuccess',
    current: { attempts: 5, succeeded: 5, conflicts: 0, days: 1 },
    previous: baseline,
    previousHash: first.hash,
    changePp: 40,
    signal: 'improved'
  });
  const db = new DatabaseSync(join(data, 'site.sqlite'));
  f.cleanup.defer(() => db.close());
  const stored = JSON.stringify(db.prepare('SELECT * FROM save_outcomes').all());
  for (const secret of ['private-topic', 'private-item', 'private-value', code, headers.cookie])
    assert.ok(!stored.includes(secret));
  for (let i = 0; i < 5; i++) assert.equal((await save(0)).status, 409);
  assert.equal(report().outcome.changePp, -10);
  assert.equal(report().outcome.signal, 'declined');
  const copy = join(dir, 'saved');
  await site.backup(copy);
  const snapshot = new DatabaseSync(join(copy, 'site.sqlite'), { readOnly: true });
  assert.equal(snapshot.prepare("SELECT name FROM sqlite_schema WHERE name='save_outcomes'").get(), undefined);
  snapshot.close();
  db.exec('DROP TABLE save_outcomes');
  assert.equal((await save(7)).status, 200);
  assert.equal(report().status, 'healthy');
  assert.equal(report().outcome, undefined);
});

test('save counters bound to a single current receipt expire and cannot follow a pointer across rollbacks', async t => {
  const f = await boundFixture(t);
  const { site, dir, add, data } = f;
  const first = await add();
  const sync = () => syncSite(site, first.id, dir);
  const release = await sync();
  const pointer = site.pointer();
  const db = new DatabaseSync(join(data, 'site.sqlite'));
  f.cleanup.defer(() => db.close());
  const today = Math.floor(Date.now() / 86400000);
  const sample = (date = today) => saveOutcome(db, site.pointer(), date * 86400000);
  const observe = site.observeSave(release);
  observe(507);
  assert.deepEqual(sample().current, { attempts: 1, succeeded: 0, conflicts: 0, days: 1 });
  db.exec('DELETE FROM save_outcomes');
  for (let offset = 16; offset >= 0; offset--) {
    db.prepare('INSERT INTO save_outcomes VALUES(?,?,?,1,1,1)').run(release, pointer.tracking, today - offset);
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM save_outcomes').get().n, 14);
  assert.deepEqual(sample().current, { attempts: 21, succeeded: 7, conflicts: 7, days: 7 });
  assert.equal(sample(today + 7).current.attempts, 0);
  const second = await add(first, 'personal', first.page);
  assert.equal(await sync(), release);
  observe(409);
  assert.equal(sample().current.attempts, 0);
  assert.equal(sample().previous, null);
  site.observeSave(release)(200);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM save_outcomes').get().n, 1);
  assert.equal(sample().current.succeeded, 1);
  await add(second);
  const newer = await sync();
  assert.equal(sample().previousHash, second.hash);
  assert.equal(sample(today + 14).previous, null);
  const late = site.observeSave(newer);
  await site.activate();
  assert.equal(site.observeSave(release), undefined);
  assert.equal(sample(), undefined);
  await site.activate();
  late(200);
  assert.equal(sample().current.attempts, 0);
});

test('authenticated journey counters follow healthy deliveries, exclude stale pages and never leave the site', async t => {
  const f = await boundFixture(t);
  const { site, dir, add, data } = f;
  const served = await start(f);
  const first = await add(null, 'personal', '<!doctype html><html><body>Notes</body></html>');
  const sync = () => syncSite(site, first.id, dir);
  const monitor = () => recoverSite(site, f.port, { inspect: async () => null });
  const report = () => recoveryReports(dir).get(first.id);
  await sync();
  await monitor();
  const { code } = await site.admin('session', {});
  const auth = await served('/api/unlock', { method: 'POST', headers: { origin }, body: { code } });
  const headers = { cookie: auth.headers['set-cookie'][0].split(';')[0], origin };
  const page = async () => (await served('/', { headers })).text.match(/data-scope="([a-f0-9]{64})"/)[1];
  assert.equal((await served('/')).text, first.page);
  assert.equal((await served('/', { headers: { cookie: 'invalid' } })).text, first.page);
  const scope = await page();
  const record = async (event, h = headers, token = scope) =>
    (await served('/api/journey', { method: 'POST', headers: h, body: [token, event] })).status;
  assert.equal(await record('first:create', { origin }), 401);
  assert.equal(await record('first:create', { cookie: headers.cookie }), 403);
  assert.equal(await record('first:create', { ...headers, origin: 'https://wrong.test' }), 403);
  assert.equal(await record('first:create', { ...headers, 'sec-fetch-site': 'cross-site' }), 403);
  assert.equal(await record('first:private-value'), 400);
  assert.equal(await record('first:search:private-value'), 400);
  assert.equal(await record('retry:edit'), 400);
  assert.equal(report().journey, undefined);
  for (const event of [
    'first:create',
    'more:filter',
    'first:edit',
    'exit:succeeded',
    'retry:cancelled',
    'retry:left',
    'retry:succeeded',
    'exit:succeeded'
  ]) {
    assert.equal(await record(event), 204);
  }
  const baseline = {
    attempts: 5,
    succeeded: 3,
    cancelled: 1,
    friction: 3,
    days: 1,
    views: 2,
    features: { create: 1, edit: 1, filter: 1, search: 0, refresh: 0, inspect: 0 }
  };
  assert.deepEqual(report().journey, {
    metric: 'workflowCompletion',
    current: baseline,
    previous: null,
    signal: 'insufficient',
    changePp: null
  });
  const next = await add(first, 'personal', first.page.replace('Notes', 'Sheets'));
  await sync();
  assert.equal(report(), undefined);
  assert.equal(await record('exit:succeeded'), 400);
  await monitor();
  assert.deepEqual(report().journey.previous, baseline);
  assert.equal(report().journey.previousHash, first.hash);
  assert.equal(report().journey.signal, 'insufficient');
  const current = await page();
  assert.notEqual(current, scope);
  assert.equal(await record('first:edit', headers, current), 204);
  for (let i = 0; i < 5; i++) assert.equal(await record('exit:succeeded', headers, current), 204);
  assert.equal(report().journey.signal, 'improved');
  assert.equal(report().journey.changePp, 40);
  const db = new DatabaseSync(join(data, 'site.sqlite'));
  f.cleanup.defer(() => db.close());
  const rows = JSON.stringify(db.prepare('SELECT * FROM journey_outcomes').all());
  for (const secret of ['private-value', 'first:', 'exit:', 'retry:', code, headers.cookie, scope, current])
    assert.ok(!rows.includes(secret));
  const copy = join(dir, 'saved');
  await site.backup(copy);
  const snapshot = new DatabaseSync(join(copy, 'site.sqlite'), { readOnly: true });
  assert.equal(snapshot.prepare("SELECT name FROM sqlite_schema WHERE name='journey_outcomes'").get(), undefined);
  snapshot.close();
  await add(next, 'personal', next.page);
  await sync();
  assert.equal(await record('exit:succeeded', headers, current), 400);
  assert.notEqual(await page(), current);
  db.exec('DROP TABLE journey_outcomes');
  assert.equal(report().journey, undefined);
  assert.equal(report().status, 'healthy');
});

test('existing journey buckets upgrade in place, counting a lookup with an edit as one bounded submission', async t => {
  const f = await boundFixture(t);
  const { site, dir, add, data } = f;
  const served = await start(f);
  const first = await add(null, 'personal', '<html><body>Notes</body></html>');
  await syncSite(site, first.id, dir);
  await recoverSite(site, f.port, { inspect: async () => null });
  const pointer = site.pointer();
  const report = () => recoveryReports(dir).get(first.id).journey;
  const db = new DatabaseSync(join(data, 'site.sqlite'));
  f.cleanup.defer(() => db.close());
  db.exec(`CREATE TABLE journey_outcomes (
    release TEXT NOT NULL, tracking TEXT NOT NULL, day INTEGER NOT NULL,
    n_attempts INTEGER NOT NULL,n_succeeded INTEGER NOT NULL,n_cancelled INTEGER NOT NULL,n_friction INTEGER NOT NULL,
    n_views INTEGER NOT NULL,n_create INTEGER NOT NULL,n_edit INTEGER NOT NULL,n_search INTEGER NOT NULL,n_filter INTEGER NOT NULL,
    n_refresh INTEGER NOT NULL,n_inspect INTEGER NOT NULL,PRIMARY KEY(release,tracking,day)
  ) STRICT`);
  db.prepare('INSERT INTO journey_outcomes VALUES(?,?,?,1,1,0,0,1,0,1,1,0,0,0)').run(
    pointer.active,
    pointer.tracking,
    Math.floor(Date.now() / 86400000)
  );
  assert.equal(report().current.succeeded, 1);
  assert.equal(report().current.funnel, undefined);
  const { code } = await site.admin('session', {});
  const auth = await served('/api/unlock', { method: 'POST', headers: { origin }, body: { code } });
  const headers = { cookie: auth.headers['set-cookie'][0].split(';')[0], origin };
  const token = (await served('/', { headers })).text.match(/data-scope="([a-f0-9]{64})"/)[1];
  const post = async event => (await served('/api/journey', { method: 'POST', headers, body: [token, event] })).status;
  for (const event of [
    'editor:direct:secret:left',
    'lookup:direct',
    'editor:empty:clear',
    'editor:found:clear:left:secret',
    'lookup:empty:secret'
  ])
    assert.equal(await post(event), 400);
  for (const event of [
    'editor:recovered:both:succeeded',
    'lookup:empty',
    'editor:found:retry:cancelled',
    'editor:direct:invalid:left',
    'exit:succeeded'
  ])
    assert.equal(await post(event), 204);
  assert.equal(report().current.succeeded, 3);
  assert.deepEqual(report().current.funnel, {
    lookups: 3,
    empty: 2,
    recovered: 1,
    edits: 2,
    completed: 1,
    validation: 2,
    corrected: 1,
    retries: 2,
    retrySuccess: 1
  });
  db.exec('UPDATE journey_outcomes SET n_lookups=4090');
  assert.equal(await post('lookup:found'), 204);
  assert.equal(await post('lookup:found'), 400);
  assert.equal(report().current.funnel.lookups, 4091);
});

test('healthy managed checks advance one backfill page, stop on a bad release and reset on automatic rollback', async t => {
  const f = await boundFixture(t);
  const { site, dir, add } = f;
  const served = await start(f);
  const first = await add();
  const sync = () => syncSite(site, first.id, dir);
  const good = await sync();
  const probe = (fault = null) =>
    recoverSite(site, f.port, { inspect: async release => (release.hash === good ? null : fault) });
  assert.equal((await probe()).proved, good);
  const { code } = await site.admin('session', {});
  const auth = await served('/api/unlock', { method: 'POST', headers: { origin }, body: { code } });
  const headers = { cookie: auth.headers['set-cookie'][0].split(';')[0], origin };
  const save = await served('/api/records/notes/backup', {
    method: 'PUT',
    headers,
    body: { revision: 0, data: { days: 7 } }
  });
  assert.equal(save.status, 200);
  await add(first, 'personal', null, { notes: { ownerName: '' } });
  const next = await sync();
  assert.equal((await probe()).backfill.phase, 'apply');
  assert.equal((await site.status()).backfill.release, next);
  assert.equal((await probe('javascript')).status, 'suspect');
  assert.equal((await site.status()).backfill.updated, 0);
  assert.equal((await probe('javascript')).status, 'rolled_back');
  assert.equal((await site.status()).backfill, undefined);
  assert.equal((await probe()).backfill, undefined);
  assert.deepEqual((await site.admin('records/notes/backup')).data, { days: 7 });
});
