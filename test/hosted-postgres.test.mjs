import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { realpath, mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { temporaryWorkspace } from './temporary-workspace.mjs';
import { initializeSite, openSite, restoreSite } from '../lib/hosted-app.mjs';

const origin = 'https://demo.example.test';
const name = 'peyton_synthetic';
const execute = promisify(execFile);

test('PostgreSQL selection refuses credential strings, unsafe names and a missing server without switching storage', async t => {
  const { dir, cleanup } = await temporaryWorkspace(t, 'peyton-db-');
  const data = join(dir, 'site');
  initializeSite(data, origin);
  const local = openSite(data, dir);
  cleanup.defer(() => local.close());
  for (const name of ['postgres', 'postgresql://localhost', 'peyton_a;drop', 'peyton_0', 'peyton_x\n'])
    await assert.rejects(local.migrate(name), /dedicated local database/);
  await assert.rejects(local.migrate(name), /PostgreSQL import failed/);
  assert.equal((await local.status()).postgres, undefined);
});

test('real PostgreSQL migration, race-safe revisions, rollback, portable backup, restart and fail-closed routing', async t => {
  for (const command of ['initdb', 'pg_ctl', 'createdb', 'psql']) {
    try {
      await execute(command, ['--version']);
    } catch (error) {
      if (error.code === 'ENOENT') return t.skip('Add PostgreSQL binaries to PATH to run the disposable cluster.');
      throw error;
    }
  }
  if (!process.getuid()) return t.skip('PostgreSQL must run as an unprivileged user.');
  const { dir, cleanup } = await temporaryWorkspace(t, 'peyton-pg-');
  const socket = await realpath(await mkdtemp('/tmp/peyton-pg-'));
  cleanup.defer(() => rm(socket, { recursive: true, force: true }));
  // A fresh data directory, private socket, no TCP listeners, no inherited
  // connection settings and no interaction with the developer's cluster.
  const env = { PATH: process.env.PATH, HOME: socket, LC_ALL: 'C', PGHOST: socket, PGPORT: '5432' };
  const run = (command, ...args) => execute(command, args, { env, timeout: 20000 });
  const cluster = join(dir, 'cluster');
  await run(
    'initdb',
    '-D',
    cluster,
    '--locale=C',
    '--encoding=UTF8',
    '--auth-local=peer',
    '--auth-host=reject',
    '--no-sync'
  );
  const start = () =>
    run(
      'pg_ctl',
      '-D',
      cluster,
      '-l',
      join(dir, 'cluster.log'),
      '-o',
      '-c listen_addresses= -k ' + socket + ' -p 5432',
      '-w',
      'start'
    );
  const stop = () => run('pg_ctl', '-D', cluster, '-m', 'fast', '-w', 'stop');
  await start();
  cleanup.defer(stop);
  await run('createdb', name);
  const sql = async query => (await run('psql', '-X', '-v', 'ON_ERROR_STOP=1', '-At', name, '-c', query)).stdout.trim();
  const data = join(dir, 'source'),
    web = join(dir, 'web');
  await mkdir(web);
  await writeFile(join(web, 'index.html'), '<main>First release</main>');
  initializeSite(data, origin);
  function open(path = data) {
    const instance = openSite(path, socket);
    cleanup.defer(() => instance.close());
    return instance;
  }
  const local = open();
  const first = await local.activate(web);
  const { code } = await local.admin('session', {});
  const unlock = await local.current().handle(
    new Request(origin + '/api/unlock', {
      method: 'POST',
      headers: { origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code })
    })
  );
  const cookie = unlock.headers.get('Set-Cookie').split(';')[0];
  const send = (app, path, revision, title = 'quote? 😊', method = 'PUT') =>
    app.current().handle(
      new Request(origin + '/api/' + path, {
        method,
        headers: { cookie, origin, 'Content-Type': 'application/json' },
        body: JSON.stringify(method === 'DELETE' ? { revision } : { revision, data: { title } })
      })
    );
  const row = 'records/notes/abc';
  await send(local, 'state', 0);
  await send(local, 'state', 1, 'Second');
  await send(local, row, 0);
  for (let i = 0; i < 64; i++) await send(local, 'records/notes/n' + i, 0);
  assert.deepEqual(await local.migrate(name), { postgres: name, used: 65 });
  await assert.rejects(local.status(), /Storage changed/);
  const db = new DatabaseSync(join(data, 'site.sqlite'), { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT COUNT(*) AS used FROM wp_peyton_records').get().used, 0);
  } finally {
    db.close();
  }
  const app = open(),
    other = open();
  assert.equal((await app.status()).postgres, name);
  assert.equal((await app.admin('state?revision=1')).data.title, 'quote? 😊');
  assert.equal((await app.admin('records/notes?limit=1')).next, 'abc');
  const race = await Promise.all([send(app, row, 1, 'A'), send(other, row, 1, 'B')]);
  assert.deepEqual(race.map(r => r.status).sort(), [200, 409]);
  assert.equal((await app.admin(row)).revision, 2);
  assert.equal((await send(app, row, 2, null, 'DELETE')).status, 200);
  assert.equal((await other.admin(row)).archived, true);
  await writeFile(join(web, 'index.html'), '<main>Update</main>');
  await writeFile(
    join(web, 'peyton.records.json'),
    JSON.stringify({ version: 1, collections: { notes: { category: '' } } })
  );
  assert.notEqual(await app.activate(web), first);
  const updated = 'records/notes/n0';
  assert.equal((await other.admin(row)).data.category, '');
  assert.equal((await app.admin(updated)).revision, 1);
  const saved = await app.current().handle(
    new Request(origin + '/api/' + updated, {
      method: 'PUT',
      headers: { cookie, origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision: 1, data: { title: 'Updated', category: 'inventory' } })
    })
  );
  assert.equal(saved.status, 200);
  assert.equal(await app.activate(), first);
  assert.equal((await send(other, updated, 2, 'Old client')).status, 200);
  assert.deepEqual((await app.admin(updated)).data, { title: 'Old client', category: 'inventory' });
  assert.equal((await app.status()).used, 65);
  assert.equal(await sql('SELECT count(*) FROM peyton.wp_peyton_records'), '65');
  await assert.rejects(app.migrate(name), /already uses/);
  const fresh = join(dir, 'fresh');
  initializeSite(fresh, origin);
  const rival = open(fresh);
  await assert.rejects(rival.migrate(name), /import failed/);
  assert.equal((await rival.status()).used, 0);
  await assert.rejects(restoreSite(data, join(dir, 'unsafe')), /portable site backup/);
  const backup = join(dir, 'backup'),
    recovery = join(dir, 'recovery');
  await app.backup(backup);
  await restoreSite(backup, recovery);
  const restored = open(recovery);
  assert.equal((await restored.status()).postgres, undefined);
  assert.equal((await restored.status()).used, 65);
  assert.equal((await restored.admin(row)).archived, true);
  assert.equal((await restored.admin(updated)).data.category, 'inventory');
  assert.equal((await restored.admin('state?revision=1')).data.title, 'quote? 😊');
  assert.equal((await send(restored, 'state', 2)).status, 401);
  // A nonnumeric category cannot be projected as an integer. A rejected
  // switch leaves the release pointer, ledger and all product rows intact.
  const prior = await app.activate();
  const change = async initial => {
    await writeFile(
      join(web, 'peyton.records.json'),
      JSON.stringify({
        version: 2,
        collections: { notes: { category: '', group: initial } },
        aliases: { notes: { group: 'category' } }
      })
    );
    return app.activate(web);
  };
  await assert.rejects(change(0), /losslessly/);
  assert.equal(app.current().hash, prior);
  assert.equal((await app.status()).recordFields.version, 1);
  const previous = await sql('SELECT sum(revision) FROM peyton.wp_peyton_records');
  const evolved = await change('');
  assert.equal((await other.admin(updated)).data.group, 'inventory');
  assert.equal((await other.admin(row)).data.group, '');
  assert.equal(await sql('SELECT sum(revision) FROM peyton.wp_peyton_records'), previous);
  const renamed = await app.current().handle(
    new Request(origin + '/api/' + updated, {
      method: 'PUT',
      headers: { cookie, origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision: 3, data: { group: 'restore' } })
    })
  );
  assert.equal(renamed.status, 200);
  assert.equal(await app.activate(), prior);
  assert.equal((await other.admin(updated)).data.category, 'restore');
  assert.equal((await send(other, updated, 4, 'Older')).status, 200);
  assert.equal(await app.activate(), evolved);
  await stop();
  await assert.rejects(app.status(), /unavailable/);
  await assert.rejects(send(other, 'state', 2), /unavailable/);
  await start();
  assert.equal((await app.status()).revision, 2);
  assert.deepEqual((await app.admin(updated)).data, { category: 'restore', group: 'restore', title: 'Older' });
  assert.equal((await other.admin(row)).archived, true);
  await sql('UPDATE peyton.identity SET capacity=123');
  await assert.rejects(app.status(), /mismatched/);
  await sql('UPDATE peyton.identity SET capacity=10000; DELETE FROM peyton.wp_peyton_record_schema');
  await assert.rejects(other.admin(row), /unavailable/);
  assert.equal(await sql('SELECT count(*) FROM peyton.wp_peyton_record_schema'), '0');
});
