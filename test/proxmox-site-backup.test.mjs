import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { initializeSite, openSite, restoreSite } from '../lib/hosted-app.mjs';
import { protectSite } from '../scripts/proxmox/site-backup.mjs';
import { temporaryWorkspace } from './temporary-workspace.mjs';

const origin = 'https://trial.example.test';
const exec = promisify(execFile);
const day = 86400000;
async function fixture(t) {
  const { dir, cleanup } = await temporaryWorkspace(t, 'peyton-site-drill-');
  const source = join(dir, 'demo'),
    vault = join(dir, 'vault'),
    web = join(dir, 'web');
  await mkdir(vault, { mode: 0o700 });
  await mkdir(web);
  initializeSite(source, origin);
  const local = openSite(source);
  cleanup.defer(() => local.close());
  const run = (n = 0, socket = dir) =>
    protectSite(source, vault, { socket, clock: () => Date.UTC(2026, 1, 1) + n * day });
  const deploy = async title => {
    await writeFile(join(web, 'index.html'), '<main>' + title + '</main>');
    return local.activate(web);
  };
  return { dir, source, vault, local, deploy, run, cleanup };
}

async function seed(app) {
  const { code } = await app.admin('session', {});
  const send = (path, body, cookie = '', method = 'POST') =>
    app.current().handle(
      new Request(origin + '/api/' + path, {
        method,
        headers: { cookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify(body)
      })
    );
  const cookie = (await send('unlock', { code })).headers.get('set-cookie').split(';')[0];
  const write = async (path, revision, title) => {
    const response = await send(path, { revision, data: { title } }, cookie, 'PUT');
    assert.equal(response.status, 200);
  };
  await write('state', 0, 'Private original');
  await write('state', 1, 'Private updated');
  await write('records/notes/backup', 0, 'Retained');
  assert.equal((await send('records/notes/backup', { revision: 1 }, cookie, 'DELETE')).status, 200);
  return cookie;
}

test('online site drill compares release, saved history and archived records without touching live access', async t => {
  const { dir, vault, source, local, deploy, run, cleanup } = await fixture(t);
  assert.match((await run()).status, /waiting/);
  const first = await deploy('Base');
  const cookie = await seed(local);
  const member = 'Private invitation';
  await local.admin('members', { action: 'invite', role: 'editor', name: member });
  const second = await deploy('Current');
  const expected = local.pointer();
  const result = await run();
  assert.equal(result.status, 'restore verified');
  assert.equal(result.backend, 'sqlite');
  assert.equal(result.revision, 2);
  assert.equal(result.records, 1);
  assert.equal(result.release, second);
  assert.deepEqual(local.pointer(), expected);
  const point = join(vault, result.id);
  const manifest = await readFile(join(point, 'verified.json'), 'utf8');
  const bytes = await readFile(join(point, 'site.sqlite'));
  assert.equal(JSON.parse(manifest).sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.ok(!bytes.includes(Buffer.from(member).toString('base64')));
  assert.doesNotMatch(manifest, /Private|Retained|example.test|session|owner.key/);
  assert.ok(!manifest.includes(await readFile(join(source, 'owner.key'), 'utf8')));
  assert.deepEqual((await readdir(point)).sort(), ['site.sqlite', 'verified.json']);
  assert.equal((await run(0.1)).status, 'already verified');
  const target = join(dir, 'recovered');
  await restoreSite(point, target);
  const restored = openSite(target);
  cleanup.defer(() => restored.close());
  assert.equal(restored.pointer().previous, first);
  assert.equal((await restored.admin('state?revision=1')).data.title, 'Private original');
  assert.equal((await restored.admin('records/notes/backup')).archived, true);
  assert.equal((await restored.admin('members')).members.length, 0);
  assert.equal((await local.admin('members')).members.length, 1);
  const check = app => app.current().handle(new Request(origin + '/api/state', { headers: { cookie } }));
  assert.equal((await check(restored)).status, 401);
  assert.equal((await check(local)).status, 200);
});

test('only verified, unchanged backups from this site rotate, only after the new rehearsal succeeds', async t => {
  const { dir, source, vault, local, deploy, run } = await fixture(t);
  await deploy('Base');
  await seed(local);
  const a = await run();
  await writeFile(join(vault, a.id, 'site.sqlite'), 'damaged');
  const b = await run(0.1);
  assert.equal(b.status, 'restore verified');
  await writeFile(join(vault, b.id, 'other'), 'keep');
  const c = await run(0.2);
  const receipt = join(vault, c.id, 'verified.json');
  const modified = JSON.stringify({ ...JSON.parse(await readFile(receipt, 'utf8')), records: 1_000_000 });
  await writeFile(receipt, modified);
  const foreign = join(vault, 'verified-1750000000000-' + crypto.randomUUID());
  await symlink(dir, foreign);
  const old = await run(1);
  for (let i = 2; i <= 7; i++) await run(i);
  const original = await readdir(vault);
  const db = new DatabaseSync(join(source, 'site.sqlite'));
  const prior = db.prepare('SELECT payload FROM wp_peyton_owner').get().payload;
  try {
    db.exec("UPDATE wp_peyton_owner SET payload='malformed'");
    await assert.rejects(run(8));
    assert.deepEqual(await readdir(vault), original);
    db.prepare('UPDATE wp_peyton_owner SET payload=?').run(prior);
  } finally {
    db.close();
  }
  await run(8);
  const files = await readdir(vault);
  assert.equal(files.length, 11);
  assert.ok(!files.includes(old.id));
  assert.equal(await readFile(join(vault, a.id, 'site.sqlite'), 'utf8'), 'damaged');
  assert.equal(await readFile(join(vault, b.id, 'other'), 'utf8'), 'keep');
  assert.equal(await readFile(receipt, 'utf8'), modified);
  assert.equal(await realpath(foreign), dir);
  await assert.rejects(run(1));
  assert.deepEqual(await readdir(vault), files);
});

test('a missing schema or lost history cannot silently advance the last good point', async t => {
  const { source, vault, local, deploy, run } = await fixture(t);
  await deploy('Base');
  await seed(local);
  const point = await run();
  const db = new DatabaseSync(join(source, 'site.sqlite'));
  try {
    db.exec('UPDATE wp_peyton_owner SET prior_one=NULL');
    await assert.rejects(run(1));
    db.exec('DELETE FROM wp_peyton_owner');
    await assert.rejects(run(1));
    db.exec('DROP TABLE wp_peyton_owner');
    await assert.rejects(run(1));
    assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='wp_peyton_owner'").get(), undefined);
    assert.deepEqual(await readdir(vault), [point.id]);
  } finally {
    db.close();
  }
});

test('a linked, shared or nested backup location is never used', async t => {
  const { dir, source, vault, deploy } = await fixture(t);
  await deploy('Base');
  const link = join(dir, 'alias');
  await symlink(vault, link);
  await assert.rejects(protectSite(source, link));
  await assert.rejects(protectSite(source, source));
  await assert.rejects(protectSite(source, join(source, 'other')));
  const marker = join(dir, 'unrelated');
  const journal = join(source, 'site.sqlite-journal');
  await writeFile(marker, 'unrelated');
  await symlink(marker, journal);
  await assert.rejects(protectSite(source, vault));
  assert.equal(await readFile(marker, 'utf8'), 'unrelated');
  await rm(journal);
  await chmod(vault, 0o755);
  await assert.rejects(protectSite(source, vault));
  assert.deepEqual(await readdir(vault), []);
});

test('Proxmox site installation includes a persistent, isolated, per-site backup timer', async () => {
  for (const name of ['site', 'site-backup']) await exec('bash', ['-n', 'scripts/proxmox/' + name + '.sh']);
  const script = await readFile('scripts/proxmox/site-backup.sh', 'utf8');
  assert.match(await readFile('scripts/proxmox/site.sh', 'utf8'), /bash scripts\/proxmox\/site-backup.sh "\$name"/);
  for (const line of [
    'Persistent=yes',
    'OnCalendar=hourly',
    'PrivateNetwork=yes',
    'User=peyton',
    'UMask=0077',
    'ProtectSystem=strict',
    '/usr/bin/flock -n $vault',
    'ReadWritePaths=$site $vault',
    'cmp -s'
  ])
    assert.ok(script.includes(line));
  await assert.rejects(exec(process.execPath, ['scripts/proxmox/site-backup.mjs', '../outside']), error => {
    assert.match(error.stderr, /failed while checking private storage/);
    assert.doesNotMatch(error.stderr, /outside/);
    return true;
  });
});

test('a live PostgreSQL site exports a verified portable copy and an outage preserves it', async t => {
  for (const name of ['initdb', 'pg_ctl', 'createdb']) {
    try {
      await exec(name, ['--version']);
    } catch (error) {
      if (error.code === 'ENOENT') return t.skip('Add PostgreSQL binaries to PATH to run the disposable cluster.');
      throw error;
    }
  }
  if (!process.getuid()) return t.skip('PostgreSQL requires an unprivileged user.');
  const { dir, local, deploy, run, vault, source, cleanup } = await fixture(t);
  const socket = await realpath(await mkdtemp('/tmp/peyton-drill-'));
  cleanup.defer(() => rm(socket, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: socket, LC_ALL: 'C', PGHOST: socket, PGPORT: '5432' };
  const command = (name, ...args) => exec(name, args, { env, timeout: 20000 });
  const cluster = join(dir, 'pg');
  await command(
    'initdb',
    '-D',
    cluster,
    '--locale=C',
    '--encoding=UTF8',
    '--auth-local=peer',
    '--auth-host=reject',
    '--no-sync'
  );
  await command(
    'pg_ctl',
    '-D',
    cluster,
    '-l',
    join(dir, 'postgres.log'),
    '-o',
    '-c listen_addresses= -k ' + socket + ' -p 5432',
    '-w',
    'start'
  );
  let active = true;
  const stop = async () => {
    if (active) await command('pg_ctl', '-D', cluster, '-m', 'fast', '-w', 'stop');
    active = false;
  };
  cleanup.defer(stop);
  const name = 'peyton_backup_trial';
  await command('createdb', name);
  await deploy('Postgres test');
  await seed(local);
  const migrating = openSite(source, socket);
  try {
    await migrating.migrate(name);
  } finally {
    await migrating.close();
  }
  const point = await run(0, socket);
  assert.equal(point.backend, 'postgresql');
  assert.equal(point.records, 1);
  assert.equal(point.revision, 2);
  await stop();
  const standby = 'standby-' + point.id;
  await assert.rejects(run(0.1, socket), /PostgreSQL/);
  assert.deepEqual((await readdir(vault)).sort(), [standby, point.id]);
  const target = join(vault, standby);
  const ready = await readFile(join(target, 'ready.json'), 'utf8');
  assert.equal(JSON.parse(ready).point, point.id);
  assert.notDeepEqual(await readFile(join(target, 'owner.key')), await readFile(join(source, 'owner.key')));
  await assert.rejects(run(1, socket), /PostgreSQL/);
  assert.equal(await readFile(join(target, 'ready.json'), 'utf8'), ready);
  assert.deepEqual((await readdir(join(vault, point.id))).sort(), ['site.sqlite', 'verified.json']);
  await writeFile(join(target, 'ready.json'), 'changed');
  await assert.rejects(run(2, socket));
  assert.equal(await readFile(join(target, 'ready.json'), 'utf8'), 'changed');
  const recovered = openSite(target);
  cleanup.defer(() => recovered.close());
  assert.equal((await recovered.status()).postgres, undefined);
  assert.equal((await recovered.admin('state?revision=1')).data.title, 'Private original');
  assert.equal((await recovered.admin('records/notes/backup')).archived, true);
});
