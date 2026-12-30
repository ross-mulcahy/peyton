import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { saveSample } from '../lib/private-roadmap.mjs';
import { join } from 'node:path';
import { mkdir, readFile, writeFile, readdir, rename, copyFile, open, unlink, symlink, chmod } from 'node:fs/promises';
import { createStore, id, now } from '../lib/store.mjs';
import { initializeSite, openSite } from '../lib/hosted-app.mjs';
import { servePrivateSite } from '../lib/hosted-server.mjs';
import { createProjectSites } from '../lib/server/project-sites.mjs';
import { temporaryWorkspace } from './temporary-workspace.mjs';

async function fixture(t) {
  const { dir: dataDir, cleanup } = await temporaryWorkspace(t, 'peyton-site-recovery-');
  const store = createStore(dataDir);
  cleanup.defer(() => store.close());
  const projectId = id(),
    workspace = 'personal',
    path = join(dataDir, 'repo');
  store.put('projects', { id: projectId, workspace, path, adoption: true, privateApp: true, isolation: 'ticket' });
  const key = 'project-site:' + projectId;
  const parent = join(dataDir, 'project-sites'),
    dir = join(parent, projectId),
    origin = 'https://' + projectId + '.invalid';
  await mkdir(parent, { mode: 0o700 });
  initializeSite(dir, origin);
  const source = openSite(dir);
  const latest = { id: 'project-objective:' + id(), runId: id(), tree: id() };
  const assets = new Map([
    ['/index.html', { body: Buffer.from('<main>Transfer planner</main>'), contentType: 'text/html' }]
  ]);
  const release = await source.publish(assets, source.pointer(), latest, async () => {});
  await source.close();
  store.put('local_settings', { id: key, projectId, workspace, path, stopped: false, updatedAt: now() });
  const get = () => store.get('local_settings', key);
  const sealed = () =>
    !!store.db.prepare('select id from local_settings where id=?').get('private-site-checkpoint:' + projectId);
  const listeners = [];
  let socketPath;
  const start = () => {
    const manager = createProjectSites(
      { store, dataDir, notifyUpdate: () => {}, objectives: { incident: () => assert.fail('unexpected coding work') } },
      {
        inspect: async () => null,
        listen: async host => {
          listeners.push(host);
          const listener = await servePrivateSite(host);
          socketPath = listener.path;
          return listener;
        }
      }
    );
    cleanup.defer(() => manager.close());
    return manager;
  };
  const host = () => listeners.at(-1),
    manager = start();
  await manager.monitor();
  assert.equal(get().status, 'healthy');
  assert.equal(get().databaseProtection.status, 'verified');
  assert.ok(sealed());
  const { code } = await host().admin('session', {});
  assert.equal(sealed(), false);
  const unlock = await host()
    .current()
    .handle(
      new Request(origin + '/api/unlock', {
        method: 'POST',
        headers: { origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ code })
      })
    );
  const headers = {
    cookie: unlock.headers.get('set-cookie').split(';')[0],
    origin,
    'Content-Type': 'application/json'
  };
  const request = async (revision = undefined, site = host()) =>
    site.current().handle(
      new Request(origin + '/api/state', {
        method: revision === undefined ? 'GET' : 'PUT',
        headers,
        body: revision === undefined ? undefined : JSON.stringify({ revision, data: { duration: 134 + revision } })
      })
    );
  assert.equal((await request(0)).status, 200);
  assert.equal(sealed(), false);
  const check = () => manager.control(projectId, { action: 'check', workspace, updatedAt: get().updatedAt });
  await check();
  assert.ok(sealed());
  const file = join(dir, 'site.sqlite'),
    folder = join(dir, 'recovery');
  const active = join(folder, 'checkpoint-' + get().databaseProtection.slot + '.sqlite');
  assert.equal((await readdir(folder)).length, 2);
  const damage = async (pos = 0, bytes = 'corrupt') => {
    const fd = await open(file, 'r+');
    try {
      await fd.write(Buffer.from(bytes), 0, bytes.length, pos);
    } finally {
      await fd.close();
    }
    return readFile(file);
  };
  return {
    store,
    file,
    dir,
    folder,
    active,
    request,
    manager,
    start,
    get,
    damage,
    release,
    check,
    sealed,
    headers,
    latest,
    socketPath
  };
}
test('the private listener counts only authorized writes and never stores the customer input', async t => {
  const { store, get, headers, socketPath, latest, release, sealed } = await fixture(t);
  const { projectId, workspace } = get();
  const row = store.put('local_settings', {
    ...latest,
    projectId,
    workspace,
    status: 'delivered',
    proof: [{ tree: latest.tree }],
    release,
    ownership: { weeklySince: now(), renew: true },
    provider: 'codex',
    grantId: null
  });
  const save = (revision, authenticated = true) =>
    new Promise((resolve, reject) => {
      const req = httpRequest(
        {
          socketPath,
          path: '/api/state',
          method: 'PUT',
          headers: { ...headers, cookie: authenticated ? headers.cookie : '', host: new URL(headers.origin).host }
        },
        res => {
          res.resume();
          res.on('end', () => resolve(res.statusCode));
        }
      );
      req.once('error', reject);
      req.end(JSON.stringify({ revision, data: { sample: 'NEVER RECORD THIS' } }));
    });
  assert.ok([401, 403].includes(await save(1, false)));
  assert.equal(await save(1), 200);
  assert.equal(sealed(), false);
  assert.equal(await save(1), 409);
  assert.deepEqual(saveSample(store, row, Date.now()), { attempts: 2, succeeded: 1, conflicts: 1, days: 1 });
  store.put('local_settings', { ...row, ownership: { ...row.ownership, stoppedAt: now() } });
  assert.equal(await save(2), 200);
  assert.equal(saveSample(store, row, Date.now()).attempts, 2);
  assert.doesNotMatch(
    JSON.stringify(store.get('local_settings', 'private-saves:' + projectId)),
    /NEVER RECORD THIS|cookie|headers/i
  );
});
test('private service recovers the exact sealed generation after restart, retaining app data and damage evidence', async t => {
  const f = await fixture(t);
  await f.manager.close();
  const saved = f.get().databaseProtection;
  const damaged = await f.damage();
  const next = f.start();
  await next.monitor();
  assert.equal(f.get().status, 'healthy');
  assert.equal(f.get().active, f.release);
  assert.equal(f.get().databaseRecoveries.length, 1);
  assert.equal(f.get().databaseRecoveries[0].snapshotAt, saved.checkedAt);
  assert.deepEqual(await (await f.request()).json(), { revision: 1, data: { duration: 134 } });
  const files = await readdir(f.folder);
  assert.equal(files.length, 3);
  assert.deepEqual(await readFile(join(f.folder, 'damaged-' + f.get().databaseRecoveries[0].id + '.sqlite')), damaged);
  assert.equal((await f.request(1)).status, 200);
  assert.equal(f.sealed(), false);
  await next.monitor();
  assert.equal(f.get().databaseRecoveries.length, 1);
});
test('a live private listener is closed before restoring a detected damaged SQLite signature', async t => {
  const f = await fixture(t);
  await f.damage();
  assert.notEqual((await f.request(1)).status, 200);
  assert.ok(f.sealed());
  await f.manager.monitor();
  assert.equal(f.get().databaseRecoveries?.length, 1);
  assert.equal(f.get().status, 'healthy');
  assert.deepEqual(await (await f.request()).json(), { revision: 1, data: { duration: 134 } });
});
test('matching modification times cannot conceal corruption from the private write barrier', async t => {
  const f = await fixture(t);
  // Preserve the timestamp at nanosecond precision, as on a filesystem
  // where the first edit occurs in the same clock tick as the backup.
  execFileSync('python3', [
    '-I',
    '-c',
    `
import os,sys
path=sys.argv[1]
s=os.stat(path)
with open(path,'r+b') as f:
    f.write(b'corrupt')
os.utime(path,ns=(s.st_atime_ns,s.st_mtime_ns))
assert os.stat(path).st_mtime_ns==s.st_mtime_ns
`,
    f.file
  ]);
  assert.notEqual((await f.request(1)).status, 200);
  assert.ok(f.sealed());
  await f.manager.monitor();
  assert.equal(f.get().databaseRecoveries?.length, 1);
  assert.deepEqual(await (await f.request()).json(), { revision: 1, data: { duration: 134 } });
});
test('a valid newer file is always preferred over an intact older checkpoint', async t => {
  const f = await fixture(t);
  await f.manager.close();
  const external = openSite(f.dir);
  try {
    assert.equal((await f.request(1, external)).status, 200);
  } finally {
    await external.close();
  }
  assert.ok(f.sealed());
  await f.start().monitor();
  assert.equal(f.get().status, 'healthy');
  assert.equal(f.get().databaseRecoveries, undefined);
  assert.deepEqual(await (await f.request()).json(), { revision: 2, data: { duration: 135 } });
});
test('a single damaged SQLite page byte can be restored after the integrity check fails', async t => {
  const f = await fixture(t);
  await f.manager.close();
  await f.damage(100, '\x00'); // SQLite schema B-tree page type
  await f.start().monitor();
  assert.equal(f.get().databaseRecoveries?.length, 1);
  assert.equal(f.get().status, 'healthy');
  assert.deepEqual(await (await f.request()).json(), { revision: 1, data: { duration: 134 } });
});
test('a lost data page can be recovered only when every other page is unchanged', async t => {
  const f = await fixture(t);
  await f.manager.close();
  const backup = await readFile(f.active);
  const pageSize = backup.readUInt16BE(16);
  assert.ok(pageSize >= 512);
  await f.damage(pageSize, Buffer.alloc(pageSize));
  await f.start().monitor();
  assert.equal(f.get().databaseRecoveries?.length, 1);
  assert.deepEqual(await (await f.request()).json(), { revision: 1, data: { duration: 134 } });
});
test('a lost page and a changed transaction counter cannot authorize a rollback', async t => {
  const f = await fixture(t);
  await f.manager.close();
  const backup = await readFile(f.active);
  const pageSize = backup.readUInt16BE(16);
  await f.damage(pageSize, Buffer.alloc(pageSize));
  const ambiguous = await f.damage(27, Buffer.from([backup[27] ^ 1]));
  await f.start().monitor();
  assert.equal(f.get().databaseRecoveries, undefined);
  assert.deepEqual(await readFile(f.file), ambiguous);
});
test('a newer write revokes the checkpoint and an interrupted invalidation blocks the write', async t => {
  const f = await fixture(t);
  f.store.db.exec(
    `CREATE TRIGGER deny_invalidation BEFORE DELETE ON local_settings WHEN OLD.id GLOB 'private-site-checkpoint:*' BEGIN SELECT RAISE(ABORT,'disk error');END`
  );
  assert.notEqual((await f.request(1)).status, 200);
  assert.ok(f.sealed());
  f.store.db.exec('DROP TRIGGER deny_invalidation');
  assert.equal((await f.request(1)).status, 200);
  assert.equal(f.sealed(), false);
  await f.manager.close();
  const damaged = await f.damage();
  await f.start().monitor();
  assert.equal(f.get().status, 'unavailable');
  assert.equal(f.get().databaseRecoveries, undefined);
  assert.deepEqual(await readFile(f.file), damaged);
});
for (const [name, mutate] of [
  [
    'replaced primary',
    async f => {
      await rename(f.file, f.file + '.other');
      await copyFile(f.file + '.other', f.file);
    }
  ],
  ['wrong owner', async f => writeFile(join(f.dir, 'owner.key'), 'a'.repeat(64))],
  ['bad snapshot', async f => writeFile(f.active, 'unreadable')],
  [
    'linked snapshot',
    async f => {
      await rename(f.active, f.active + '.other');
      await symlink(f.active + '.other', f.active);
    }
  ],
  ['unsafe permissions', async f => chmod(f.active, 0o644)],
  ['possible pending writes', async f => writeFile(f.file + '-wal', 'pending', { mode: 0o600 })],
  ['linked sidecar', async f => symlink(f.active, f.file + '-journal')],
  [
    'different objective',
    async f => f.store.put('local_settings', { ...f.get(), objectiveId: 'project-objective:' + id() })
  ],
  ['unrelated damage', async f => f.damage(210, 'other')],
  [
    'other workspace',
    async f => {
      const current = f.get();
      f.store.put('projects', { ...f.store.get('projects', current.projectId), workspace: 'work' });
      f.store.put('local_settings', { ...current, workspace: 'work' });
    }
  ]
])
  test('no automatic private database replacement with ' + name, async t => {
    const f = await fixture(t);
    await f.manager.close();
    await f.damage();
    await mutate(f);
    const damaged = await readFile(f.file);
    await f.start().monitor();
    assert.equal(f.get().status, 'unavailable');
    assert.equal(f.get().databaseRecoveries, undefined);
    assert.deepEqual(await readFile(f.file), damaged);
  });
test('a private checkpoint never initializes a missing database', async t => {
  const f = await fixture(t);
  await f.manager.close();
  await unlink(f.file);
  await f.start().monitor();
  assert.equal(f.get().status, 'unavailable');
  await assert.rejects(readFile(f.file), { code: 'ENOENT' });
});
