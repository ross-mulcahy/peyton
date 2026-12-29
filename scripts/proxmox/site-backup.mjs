// The timer runs under an exclusive lock on its private, per-site vault.
// Never put a backup or a rehearsal in a served site or change a live pointer.
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  copyFile,
  lstat,
  mkdtemp,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  statfs,
  unlink,
  writeFile
} from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { openSite, restoreSite } from '../../lib/hosted-app.mjs';

const database = 'site.sqlite';
const receipt = 'verified.json';
const keep = 7;

function requireSafe(ok) {
  if (!ok) throw Error('Could not establish a safe site recovery point.');
}

async function owned(path, dir = false) {
  const stat = await lstat(path);
  requireSafe(
    (dir ? stat.isDirectory() : stat.isFile() && stat.nlink === 1) &&
      stat.uid === process.getuid() &&
      !(stat.mode & 0o077) &&
      (await realpath(path)) === path
  );
  return stat;
}

async function seal(path, sync = false) {
  const expected = await owned(path);
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const actual = await handle.stat();
    requireSafe(actual.isFile() && expected.ino === actual.ino && expected.dev === actual.dev);
    const hash = createHash('sha256');
    const buf = Buffer.allocUnsafe(128 * 1024);
    for (;;) {
      const { bytesRead } = await handle.read(buf);
      if (!bytesRead) break;
      hash.update(buf.subarray(0, bytesRead));
    }
    if (sync) await handle.sync();
    return hash.digest('hex');
  } finally {
    await handle.close();
  }
}

async function flush(path) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

// Never bootstrap missing product tables or compete with the live health
// probe. For PostgreSQL the portable exporter checks the database identity
// and schema in its own transaction, so reserve space for a full site.
function preflight(file) {
  const db = new DatabaseSync(file, { readOnly: true, timeout: 5000 });
  try {
    db.exec('PRAGMA trusted_schema = OFF; BEGIN');
    const { owner, capacity } = db.prepare('SELECT owner, capacity FROM site WHERE id=1').get();
    const schema = db.prepare('SELECT schema_version FROM wp_peyton_record_schema').all();
    requireSafe(schema.length === 1 && schema[0].schema_version === 1);
    const { used } = db.prepare('SELECT COUNT(*) AS used FROM wp_peyton_records').get();
    const state = db.prepare('SELECT revision FROM wp_peyton_owner').get();
    const postgres = String(owner).startsWith('postgres:');
    if (postgres) requireSafe(!used && !state);
    return { postgres, used: Number(used), revision: Number(state?.revision ?? 0), capacity: Number(capacity), owner };
  } finally {
    db.close();
  }
}

// Compare every saved revision and archived row across the restore, ignoring
// the rotated owner. Stream the rows and keep the digest local to the drill.
function inventory(path) {
  const db = new DatabaseSync(join(path, database), { readOnly: true });
  const hash = createHash('sha256');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let revision = 0,
    records = 0;
  try {
    db.exec('PRAGMA trusted_schema = OFF');
    const config = db
      .prepare('SELECT owner, origin, capacity, active, previous, tracking, binding FROM site WHERE id=1')
      .get();
    const { owner, ...site } = config;
    requireSafe(
      !db.prepare("SELECT 1 FROM sqlite_schema WHERE name IN ('wp_peyton_sessions','wp_peyton_members')").get()
    );
    for (const table of ['wp_peyton_owner', 'wp_peyton_records']) {
      hash.update(table);
      for (const row of db.prepare('SELECT * FROM ' + table + ' ORDER BY slot').iterate()) {
        const { workspace, ...data } = row;
        if (typeof data.revision !== 'number' || typeof data.payload !== 'string') throw Error('Invalid row');
        requireSafe(workspace === owner && Number.isSafeInteger(data.revision) && data.revision > 0);
        if (table === 'wp_peyton_owner') {
          requireSafe(data.slot === 0 && !revision);
          revision = data.revision;
          const history = [data.prior_one, data.prior_two, data.prior_three];
          requireSafe(history.every((v, i) => (revision > i + 1 ? v != null : v == null)));
        } else {
          requireSafe(data.slot === records && (data.archived === 0 || data.archived === 1));
          records++;
        }
        for (const encoded of [data.payload, data.prior_one, data.prior_two, data.prior_three]) {
          if (encoded == null) continue;
          if (typeof encoded !== 'string') throw Error('Invalid payload');
          const bytes = Buffer.from(encoded, 'base64');
          const value = JSON.parse(decoder.decode(bytes));
          requireSafe(
            value && typeof value === 'object' && !Array.isArray(value) && bytes.toString('base64') === encoded
          );
        }
        hash.update(JSON.stringify(data));
      }
    }
    return { site, revision, records, digest: hash.digest('hex') };
  } finally {
    db.close();
  }
}

async function rehearse(snapshot, trial, expected) {
  // The host removes sessions and grants during export. Rebuild the copy
  // so deleted rows and stale release bytes cannot remain in free pages.
  const file = join(snapshot, database);
  const copy = new DatabaseSync(file);
  try {
    copy.exec('PRAGMA trusted_schema = OFF; VACUUM; PRAGMA wal_checkpoint(TRUNCATE)');
  } finally {
    copy.close();
  }
  const sha256 = await seal(file);
  const before = inventory(snapshot);
  const { active, previous, binding, tracking } = expected;
  requireSafe(
    isDeepStrictEqual(
      { active, previous, binding, tracking },
      {
        active: before.site.active,
        previous: before.site.previous,
        binding: before.site.binding,
        tracking: before.site.tracking
      }
    )
  );
  return verifyRestore(snapshot, trial, before, sha256);
}

async function verifyRestore(snapshot, trial, before, sha256) {
  const { active } = before.site;
  await restoreSite(snapshot, trial);
  requireSafe(isDeepStrictEqual(before, inventory(trial)));
  const restored = openSite(trial);
  try {
    const status = await restored.status();
    requireSafe(
      !status.postgres &&
        restored.current().hash === active &&
        status.used === before.records &&
        status.revision === before.revision &&
        (await restored.admin('state')).revision === before.revision
    );
    return { release: active, revision: status.revision, records: status.used, sha256 };
  } finally {
    await restored.close();
  }
}

const sign = (key, data) =>
  createHmac('sha256', key).update('peyton-site-backup-v1\n').update(JSON.stringify(data)).digest('hex');

// Foreign generations, altered copies, links and extra files never qualify
// as recovery points or as deletion candidates.
async function previous(vault, id, key) {
  if (!/^verified-\d{13}-[a-f0-9-]{36}$/.test(id)) return;
  const dir = join(vault, id);
  try {
    await owned(dir, true);
    if ((await readdir(dir)).sort().join('/') !== database + '/' + receipt) return;
    const manifest = join(dir, receipt);
    if ((await owned(manifest)).size > 2048) return;
    const { signature, ...data } = JSON.parse(await readFile(manifest, 'utf8'));
    if (
      data.format !== 'peyton-site-backup-v1' ||
      data.id !== id ||
      signature !== sign(key, data) ||
      Date.parse(data.at) !== Number(id.slice(9, 22)) ||
      data.sha256 !== (await seal(join(dir, database)))
    )
      return;
    return data;
  } catch {
    return;
  }
}

// During a PostgreSQL outage, materialize one isolated replacement per
// verified generation. No traffic, grants or writes are ever redirected.
// It remains a point-in-time copy until newer writes can be accounted for.
const standbyName = point => 'standby-' + point.id;
const ready = 'ready.json';
async function standbyMatches(dir, point, secret) {
  await owned(dir, true);
  requireSafe((await readdir(dir)).sort().join('/') === 'owner.key/ready.json/site.sqlite');
  const path = join(dir, ready);
  requireSafe((await owned(path)).size <= 1024);
  const { signature, ...info } = JSON.parse(await readFile(path, 'utf8'));
  requireSafe(
    info.type === 'offline-standby' &&
      info.point === point.id &&
      info.release === point.release &&
      signature === sign(secret, info) &&
      info.image === (await seal(join(dir, database))) &&
      info.owner === (await seal(join(dir, 'owner.key')))
  );
}

async function prepareStandby(vault, point, secret, current) {
  const dir = join(vault, standbyName(point));
  if ((await readdir(vault)).includes(standbyName(point))) {
    await standbyMatches(dir, point, secret);
    await current();
    return;
  }
  const image = join(vault, point.id, database);
  const space = await statfs(vault);
  requireSafe(space.bavail * space.bsize > 512 * 1024 * 1024 + (await owned(image)).size * 3);
  const work = await mkdtemp(join(vault, '.drill-'));
  try {
    // Do not open the retained recovery point with SQLite. Sidecars, even
    // from a read-only connection, would invalidate its immutable receipt.
    const input = join(work, database);
    await copyFile(image, input, constants.COPYFILE_EXCL);
    requireSafe((await seal(input)) === point.sha256);
    const target = join(work, 'restored');
    const before = inventory(work);
    requireSafe(
      before.site.active === point.release && before.records === point.records && before.revision === point.revision
    );
    await verifyRestore(work, target, before, point.sha256);
    const info = {
      type: 'offline-standby',
      point: point.id,
      release: point.release,
      image: await seal(join(target, database), true),
      owner: await seal(join(target, 'owner.key'), true)
    };
    const path = join(target, ready);
    await writeFile(path, JSON.stringify({ ...info, signature: sign(secret, info) }) + '\n', {
      flag: 'wx',
      mode: 0o600
    });
    await flush(path);
    await flush(target);
    await standbyMatches(target, point, secret);
    await current();
    requireSafe(
      (await previous(vault, point.id, secret))?.sha256 === point.sha256 &&
        !(await readdir(vault)).includes(standbyName(point))
    );
    await rename(target, dir);
    await flush(vault);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

export async function protectSite(
  source,
  vault,
  { clock = Date.now, socket = '/var/run/postgresql', report = undefined } = {}
) {
  requireSafe(!source.startsWith(vault + '/') && !vault.startsWith(source + '/') && source !== vault);
  await owned(source, true);
  await owned(vault, true);
  const file = join(source, database);
  const info = await owned(file);
  const key = join(source, 'owner.key');
  requireSafe((await owned(key)).size === 64);
  const secret = await readFile(key);
  const lineage = createHash('sha256').update(secret).digest('hex');
  const names = (await readdir(vault)).sort().reverse();
  const ids = [];
  let latest;
  const now = clock();
  for (const name of names) {
    const item = await previous(vault, name, secret);
    if (!item) continue;
    requireSafe(Date.parse(item.at) <= now);
    latest ??= item;
    if (new Date(now).toISOString().slice(0, 10) === latest.at.slice(0, 10)) break;
    ids.push(name);
  }
  report?.('checking database identity and free space');
  let bytes = info.size;
  for (const suffix of ['-wal', '-shm', '-journal']) {
    try {
      bytes += (await owned(file + suffix)).size;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  const live = openSite(source, socket);
  let staging;
  try {
    const expected = live.pointer();
    if (!expected.active) return { status: 'waiting for a first delivery' };
    const status = preflight(file);
    if (status.postgres && latest?.backend === 'postgresql' && latest.release === expected.active) {
      try {
        await live.admin('state');
      } catch (error) {
        report?.('checking the last verified PostgreSQL recovery point');
        await prepareStandby(vault, latest, secret, async () => {
          const current = await owned(file);
          requireSafe(
            info.dev === current.dev &&
              info.ino === current.ino &&
              isDeepStrictEqual(live.pointer(), expected) &&
              preflight(file).owner === status.owner &&
              (await seal(key)) === lineage
          );
        });
        report?.('reading PostgreSQL. Verified offline standby available for ' + latest.id + ' from ' + latest.at);
        throw error;
      }
    }
    if (latest && new Date(now).toISOString().slice(0, 10) === latest.at.slice(0, 10))
      return { status: 'already verified', at: latest.at };
    const space = await statfs(vault);
    const estimate = bytes + (status.postgres ? status.capacity * 12288 : 0);
    requireSafe(space.bavail * space.bsize > 512 * 1024 * 1024 + estimate * 3);
    staging = await mkdtemp(join(vault, '.drill-'));
    const snapshot = join(staging, 'backup');
    report?.('exporting site data');
    await live.backup(snapshot);
    report?.('restoring and comparing the copy');
    const evidence = await rehearse(snapshot, join(staging, 'restored'), expected);
    requireSafe(
      isDeepStrictEqual(live.pointer(), expected) &&
        preflight(file).owner === status.owner &&
        (await seal(key)) === lineage &&
        evidence.records >= Math.max(status.used, latest?.records ?? 0) &&
        evidence.revision >= Math.max(status.revision, latest?.revision ?? 0)
    );
    const current = await owned(file);
    requireSafe(info.dev === current.dev && info.ino === current.ino);
    // A read-only rehearsal can leave WAL sidecars. A writable connection
    // to the disposable copy checkpoints it and drops those files on close.
    const copy = new DatabaseSync(join(snapshot, database));
    try {
      copy.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } finally {
      copy.close();
    }
    requireSafe((await readdir(snapshot)).join('') === database);
    requireSafe(evidence.sha256 === (await seal(join(snapshot, database), true)));
    const id = 'verified-' + now + '-' + randomUUID();
    const result = {
      id,
      at: new Date(now).toISOString(),
      backend: status.postgres ? 'postgresql' : 'sqlite',
      ...evidence
    };
    const manifest = join(snapshot, receipt);
    const data = { format: 'peyton-site-backup-v1', ...result };
    report?.('saving the verified recovery point');
    await writeFile(manifest, JSON.stringify({ ...data, signature: sign(secret, data) }) + '\n', {
      mode: 0o600,
      flag: 'wx'
    });
    await flush(manifest);
    await flush(snapshot);
    await rename(snapshot, join(vault, id));
    await flush(vault);
    report?.('rotating older verified points');
    for (const old of ids.slice(keep - 1)) {
      const point = await previous(vault, old, secret);
      if (!point) continue;
      if (names.includes(standbyName(point))) {
        const dir = join(vault, standbyName(point));
        try {
          await standbyMatches(dir, point, secret);
        } catch {
          continue;
        }
        for (const name of [database, 'owner.key', ready]) await unlink(join(dir, name));
        await rmdir(dir);
      }
      await unlink(join(vault, old, database));
      await unlink(join(vault, old, receipt));
      await rmdir(join(vault, old));
    }
    return { status: 'restore verified', ...result };
  } finally {
    try {
      await live.close();
    } finally {
      if (staging) await rm(staging, { recursive: true, force: true });
    }
  }
}

if (import.meta.main) {
  process.umask(0o077);
  let stage = 'checking private storage';
  try {
    const name = process.argv[2];
    requireSafe(process.argv.length === 3 && /^[a-z][a-z0-9-]{0,30}$/.test(name));
    const report = value => {
      stage = value;
    };
    const result = await protectSite(join('/var/lib/peyton-sites', name), join('/var/backups/peyton-sites', name), {
      report
    });
    console.log(JSON.stringify(result));
  } catch {
    console.error('Site backup failed while ' + stage + '. The timer will retry.');
    process.exitCode = 1;
  }
}
