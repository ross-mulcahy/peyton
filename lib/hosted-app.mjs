import { createHash, randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { recordBackfill } from './hosted-backfill.mjs';
import {
  capturePrivateRestore,
  discardPrivateRestore,
  dismissPrivateRestore,
  createPrivateRevisionLookup,
  recoveryPoint,
  swapPrivateRestore
} from './private-restore.mjs';
import { fieldRegistry, inspectRelease } from './hosted-fields.mjs';
import { cloudHandler } from './goal-cloud-api.mjs';
import { saveObserver, journeyObserver } from './hosted-outcomes.mjs';
import { postgresStorage } from './hosted-postgres.mjs';
import { cloudAssets } from './goal-cloud.mjs';
import { webAssets } from './preview.mjs';
import { scanFolder } from './ticket-workspace.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const dbName = 'site.sqlite';

// Keep just the matching predecessor's synthetic checks. Truncate the
// chain here so repeated updates cannot accumulate old releases or data.
function privateTracking(latest, hash, now, previous) {
  const next = { ...latest, release: hash };
  if (!latest.journeySource || !previous || !now.tracking) return next;
  const old = JSON.parse(now.tracking);
  const checks = old.release === previous ? old : old.previousChecks;
  if (checks?.release !== previous || !checks.journeySource) return next;
  const { release, journey, journeySource, outcome, additional, outcomeDigest } = checks;
  return { ...next, previousChecks: { release, journey, journeySource, outcome, additional, outcomeDigest } };
}
const maxBytes = 8 * 1024 * 1024;
const ensure = (ok, message = 'Invalid hosted site.') => {
  if (!ok) throw Error(message);
};

function validate(origin, capacity) {
  const url = new URL(origin);
  ensure(url.protocol === 'https:' && url.origin === origin, 'Use a dedicated HTTPS origin without a trailing slash.');
  ensure(Number.isSafeInteger(capacity) && capacity >= 1024 && capacity <= 100000, 'Choose 1024 to 100000 records.');
}

function privatePath(path, folder = false) {
  const info = lstatSync(path);
  ensure(
    (folder ? info.isDirectory() : info.isFile() && info.nlink === 1) &&
      info.uid === process.getuid() &&
      !(info.mode & 0o077),
    'Use a private site owned by this user.'
  );
  return path;
}

function readRelease(row) {
  ensure(row && digest(row.assets) === row.hash, 'No verified release. Deploy a web folder first.');
  const files = new Map(JSON.parse(row.assets));
  ensure(files.has('/index.html'));
  return { hash: row.hash, files };
}

function checkDatabase(db) {
  ensure(db.prepare('PRAGMA integrity_check').get().integrity_check === 'ok', 'SQLite integrity check failed.');
  const config = db.prepare('SELECT * FROM site WHERE id = 1').get();
  validate(config.origin, config.capacity);
  for (const hash of [config.active, config.previous]) {
    if (hash) readRelease(db.prepare('SELECT * FROM releases WHERE hash = ?').get(hash));
  }
  return config;
}

// Dispatch the same SQL as the hosted Worker. Slots are never deleted or
// reused. An indexed seek avoids recounting an entire collection per insert.
export function hostedSqlite(db) {
  return {
    nextSlot(workspace) {
      const row = db
        .prepare('SELECT slot FROM wp_peyton_records WHERE workspace = ? ORDER BY slot DESC LIMIT 1')
        .get(workspace);
      return (row?.slot ?? -1) + 1;
    },
    prepare(sql) {
      const s = db.prepare(sql.replace(/^INSERT IGNORE /, 'INSERT OR IGNORE '));
      let args = [];
      return {
        bind(...values) {
          args = values;
          return this;
        },
        first: () => s.get(...args) ?? null,
        all: () => s.all(...args),
        run: () => s.run(...args)
      };
    }
  };
}

function newSite(dir) {
  mkdirSync(dir, { mode: 0o700 });
  const file = join(dir, dbName);
  writeFileSync(file, '', { mode: 0o600, flag: 'wx' });
  return file;
}

function siteKey(dir) {
  const key = randomBytes(32).toString('hex');
  writeFileSync(join(dir, 'owner.key'), key, { mode: 0o600, flag: 'wx' });
  return digest(key);
}

export function initializeSite(dir, origin, capacity = 10000) {
  validate(origin, capacity);
  const db = new DatabaseSync(newSite(dir));
  try {
    db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE releases (hash TEXT PRIMARY KEY, assets TEXT NOT NULL);
      CREATE TABLE site (id INTEGER PRIMARY KEY CHECK(id=1), owner TEXT NOT NULL,
        origin TEXT NOT NULL, capacity INTEGER NOT NULL, active TEXT, previous TEXT, tracking TEXT, binding TEXT);`);
    db.prepare('INSERT INTO site(id, owner, origin, capacity) VALUES (1, ?, ?, ?)').run(siteKey(dir), origin, capacity);
  } finally {
    db.close();
  }
}

// Always snapshot via SQLite, never copy a live DB file. Neither owner key
// nor sessions are portable. Restore only to a new directory and bind every
// data row to a fresh owner so lost or revoked invitations cannot return.
async function snapshot(db, dir, restoring, storage = null) {
  const file = newSite(dir);
  await backup(db, file);
  const copy = new DatabaseSync(file);
  try {
    const config = checkDatabase(copy);
    const owner = storage?.owner ?? config.owner;
    ensure(
      storage ? config.owner === storage.marker : /^[a-f0-9]{64}$/.test(owner),
      'Use a portable site backup, not a PostgreSQL control file.'
    );
    copy.exec(
      'BEGIN IMMEDIATE; DROP TABLE IF EXISTS wp_peyton_sessions; DROP TABLE IF EXISTS wp_peyton_members; DROP TABLE IF EXISTS recovery; DROP TABLE IF EXISTS save_outcomes; DROP TABLE IF EXISTS journey_outcomes;'
    );
    discardPrivateRestore(copy);
    // A proposed repair has not been promoted and is not portable evidence.
    copy.exec(
      'DELETE FROM releases WHERE hash IS NOT (SELECT active FROM site) AND hash IS NOT (SELECT previous FROM site)'
    );
    if (storage) {
      await storage.pg.exportTo(copy);
      copy.prepare('UPDATE site SET owner=? WHERE id=1').run(owner);
    }
    if (restoring) {
      const fresh = siteKey(dir);
      for (const table of ['wp_peyton_records', 'wp_peyton_owner']) {
        if (copy.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name=?").get(table)) {
          ensure(!copy.prepare('SELECT 1 FROM ' + table + ' WHERE workspace <> ? LIMIT 1').get(owner));
          copy.prepare('UPDATE ' + table + ' SET workspace = ? WHERE workspace = ?').run(fresh, owner);
        }
      }
      copy.prepare('UPDATE site SET owner = ? WHERE id = 1').run(fresh);
    }
    // Rebuild the portable file so free pages cannot carry private
    // recovery data, even with SQLite secure deletion disabled.
    copy.exec('COMMIT; VACUUM; PRAGMA wal_checkpoint(TRUNCATE);');
    checkDatabase(copy);
  } finally {
    copy.close();
  }
}

export async function restoreSite(source, dir) {
  privatePath(source, true);
  const db = new DatabaseSync(privatePath(join(source, dbName)), { readOnly: true });
  try {
    await snapshot(db, dir, true);
  } finally {
    db.close();
  }
}

async function releaseBundle(folder) {
  const capture = new Map();
  const inventory = await scanFolder(resolve(folder), {
    goal: true,
    capture,
    exact: true,
    limits: { files: 1000, bytes: maxBytes }
  });
  const files = webAssets(inventory, capture, '');
  ensure(
    capture.size === files.size && ![...files.keys()].some(path => path.startsWith('/api/')),
    'Deploy only supported static files outside /api/.'
  );
  return bundle(files);
}

async function bundle(files) {
  const stage = await mkdtemp(join(tmpdir(), 'peyton-site-'));
  try {
    return JSON.stringify(await cloudAssets(files, stage, maxBytes));
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

export function openSite(dir, socket = '/var/run/postgresql', recovery = undefined) {
  privatePath(dir, true);
  const key = readFileSync(privatePath(join(dir, 'owner.key')), 'utf8');
  ensure(/^[a-f0-9]{64}$/.test(key));
  const db = new DatabaseSync(privatePath(join(dir, dbName)), { timeout: 5000 });
  try {
    recovery?.attach(db);
    return connect(db, key, resolve(dir), socket);
  } catch (error) {
    db.close();
    throw error;
  }
}

function connect(db, key, dir, socket) {
  const { origin, owner: marker, capacity } = db.prepare('SELECT * FROM site WHERE id = 1').get();
  validate(origin, capacity);
  const owner = digest(key);
  const postgres = marker.startsWith('postgres:') ? marker.split(':')[1] : null;
  const binding = name => 'postgres:' + name + ':' + digest(name + ':' + key);
  ensure(marker === (postgres ? binding(postgres) : owner), 'Owner key does not match the database.');
  db.exec('PRAGMA trusted_schema = OFF; PRAGMA synchronous = FULL;');
  const database = {
    ...hostedSqlite(db),
    initialRevision: postgres ? undefined : createPrivateRevisionLookup(db)
  };
  const pg = postgres && postgresStorage(postgres, owner, capacity, database, socket);
  const same = () =>
    ensure(
      db.prepare('SELECT owner FROM site WHERE id=1').get().owner === marker,
      'Storage changed. Reopen this site.'
    );
  const migration = recordBackfill(db, pg, owner, capacity, current, same);
  const registry = fieldRegistry(db, postgres);
  const api = (hash, contract = null) => {
    const handle = pg ? pg.api(hash, contract) : cloudHandler(database, hash, owner, capacity, contract);
    return request => {
      same();
      return handle(request);
    };
  };
  const active = db.prepare('SELECT active, previous FROM site WHERE id = 1');
  // The generation protects against an ABA release switch while a probe is
  // running. Do not copy health proofs or incident streaks into a restore.
  db.exec(
    'CREATE TABLE IF NOT EXISTS recovery (id INTEGER PRIMARY KEY CHECK(id=1), generation INTEGER NOT NULL, data TEXT NOT NULL)'
  );
  const pointer = () =>
    db
      .prepare(
        'SELECT active, previous, tracking, binding, COALESCE((SELECT generation FROM recovery WHERE id=1),0) AS generation FROM site WHERE id = 1'
      )
      .get();
  const protection = () => JSON.parse(db.prepare('SELECT data FROM recovery WHERE id=1').get()?.data ?? '{}');
  const save = db.prepare('INSERT OR REPLACE INTO recovery(id,generation,data) VALUES(1,?,?)');
  const version = db.prepare('SELECT * FROM releases WHERE hash = ?');
  let cached;
  function current() {
    // One SELECT checks and retrieves the active bundle, so a concurrent
    // release switch cannot leave a mixed version in memory.
    const row = db
      .prepare(
        `SELECT hash, CASE WHEN hash <> ? THEN assets END AS assets
      FROM releases JOIN site ON active = hash WHERE site.id = 1`
      )
      .get(cached?.hash ?? '');
    if (!row || row.hash !== cached?.hash) {
      const release = readRelease(row);
      cached = { ...release, handle: api(row.hash, registry.contract(release)) };
    }
    return cached;
  }

  async function admin(path, input = null, hash = active.get().active ?? '') {
    const response = await api(
      hash,
      path.startsWith('records/') ? registry.contract(current()) : null
    )(
      new Request(origin + '/api/' + path, {
        method: input ? 'POST' : 'GET',
        headers: { 'X-Workspace': key, 'Content-Type': 'application/json' },
        body: input ? JSON.stringify(input) : undefined
      })
    );
    const result = await response.json();
    ensure(response.ok, result.error ?? 'Site operation failed.');
    return result;
  }

  async function status(hash = active.get().active ?? '') {
    const { revision, schema, ok } = await admin('probe', null, hash);
    if (pg) {
      ensure(ok && schema === 1, 'Unexpected SQL state.');
      return {
        origin,
        ...active.get(),
        binding: JSON.parse(pointer().binding),
        revision,
        used: await pg.used(),
        capacity,
        postgres,
        ...migration.status(),
        ...registry.status()
      };
    }
    db.exec('CREATE INDEX IF NOT EXISTS record_page ON wp_peyton_records(workspace,bucket,archived,item_id)');
    const { used, end } = db
      .prepare('SELECT COUNT(*) AS used, COALESCE(MAX(slot)+1,0) AS end FROM wp_peyton_records WHERE workspace = ?')
      .get(owner);
    ensure(ok && schema === 1 && end === used && used <= capacity, 'Unexpected SQL state.');
    return {
      origin,
      ...active.get(),
      binding: JSON.parse(pointer().binding),
      revision,
      used,
      capacity,
      ...migration.status(),
      ...registry.status()
    };
  }

  // Offline only. Publish the binding after the independent PostgreSQL
  // transaction commits. Interrupted imports leave SQLite authoritative
  // and a second attempt cannot overwrite an existing destination.
  async function migrate(name) {
    ensure(!pg, 'Site already uses PostgreSQL.');
    const target = postgresStorage(name, owner, capacity, database, socket);
    await status();
    db.exec('BEGIN IMMEDIATE');
    try {
      same();
      const used = await target.install(db, key, origin);
      db.exec('DELETE FROM wp_peyton_records; DELETE FROM wp_peyton_owner;');
      db.prepare('UPDATE site SET owner=? WHERE id=1').run(binding(name));
      db.exec('COMMIT');
      return { postgres: name, used };
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    } finally {
      await target.close();
    }
  }

  async function activate(folder = null) {
    const expected = pointer();
    if (folder !== null && (expected.tracking || expected.binding))
      throw Error('This site follows a verified project.');
    const assets = folder === null ? null : await releaseBundle(folder);
    return switchTo(expected, assets);
  }

  async function publish(files, expected, latest, verify, upgrade = undefined) {
    const assets = await bundle(files);
    const hash = digest(assets);
    const health = protection();
    ensure(
      health.failed !== hash && health.incident !== hash && !health.quarantine?.includes(hash),
      'Recovery held this release. Deliver a corrected web build.'
    );
    ensure(expected.tracking || !expected.active || expected.active === hash, 'Bind an empty or matching site.');
    const repair = health.failed || health.incident || health.candidate || health.status === 'blocked';
    if (!repair && health.confirmations < 2) return { waiting: true };
    if (!repair) return switchTo(expected, assets, latest, verify, null, upgrade);
    // The sync service may read project sources. It never runs browser code.
    // Leave only the scanned static bytes for the isolated recovery service.
    const candidate = { ...latest, release: hash };
    const prior = health.candidate;
    // The staged receipt has made a SQLite round trip. Compare the full
    // nested task suite by value and exclude only host-owned probe fields.
    const staged = prior && { ...prior };
    if (staged) {
      delete staged.state;
      delete staged.checkedAt;
    }
    if (prior && isDeepStrictEqual(candidate, staged)) {
      if (prior.state === 'held') return { held: true };
      if (prior.state !== 'passed') return { staged: true };
      if (!['healthy', 'blocked'].includes(health.status)) return { waiting: true };
      const age = Date.now() - Date.parse(prior.checkedAt);
      if (age >= 0 && age < 300000) return switchTo(expected, assets, latest, verify, health, upgrade);
    }
    await verify();
    db.exec('BEGIN IMMEDIATE');
    try {
      same();
      ensure(
        JSON.stringify(pointer()) === JSON.stringify(expected) &&
          JSON.stringify(protection()) === JSON.stringify(health),
        'Deployment changed. Try again.'
      );
      db.prepare('INSERT OR IGNORE INTO releases(hash,assets) VALUES(?,?)').run(hash, assets);
      readRelease(version.get(hash));
      db.prepare('DELETE FROM releases WHERE hash IS NOT ? AND hash IS NOT ? AND hash IS NOT ?').run(
        expected.active,
        expected.previous,
        hash
      );
      save.run(expected.generation + 1, JSON.stringify({ ...health, candidate: { ...candidate, state: 'pending' } }));
      db.exec('COMMIT');
      return { staged: true };
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  async function switchTo(expected, assets, latest = null, verify = null, repair = null, upgrade = undefined) {
    const hash = assets ? digest(assets) : expected.previous;
    ensure(hash, 'No previous release.');
    await status(hash);
    if (verify) await verify();
    const release = assets && readRelease({ hash, assets });
    const inspect = release && inspectRelease(release);
    let unchanged;
    if (upgrade && expected.active && release) {
      ensure(!pg, 'The private data check requires local storage.');
      unchanged = await upgrade({ db, owner, release, capacity, previous: readRelease(version.get(expected.active)) });
      ensure(typeof unchanged === 'function', 'No saved data check was completed.');
      // Authorization and the reviewed source may change while the trial runs.
      await verify();
    }
    // The deployment transaction only changes the local release and field
    // ledger. For PostgreSQL, keep the product writer lock until it commits.
    if (inspect && pg) return pg.verifyRecords(inspect, commit);
    return commit();

    function commit() {
      db.exec('BEGIN IMMEDIATE');
      try {
        const now = pointer();
        same();
        ensure(JSON.stringify(now) === JSON.stringify(expected), 'Deployment changed. Try again.');
        unchanged?.();
        const health = protection();
        if (repair)
          ensure(
            JSON.stringify(health) === JSON.stringify(repair) &&
              repair.candidate?.release === hash &&
              repair.candidate.state === 'passed',
            'Recovery evidence changed.'
          );
        if (latest && !repair)
          ensure(
            !health.incident && !health.failed && health.status !== 'blocked' && !health.candidate,
            'Recovery changed.'
          );
        if (assets) db.prepare('INSERT OR IGNORE INTO releases(hash, assets) VALUES (?, ?)').run(hash, assets);
        const candidate = readRelease(version.get(hash));
        if (inspect && !pg) {
          if (inspect.index) {
            const keys = db.prepare('SELECT bucket,item_id FROM wp_peyton_records WHERE workspace=?');
            for (const row of keys.iterate(owner)) inspect.index(row);
          }
          const rows = db.prepare('SELECT bucket,payload FROM wp_peyton_records WHERE workspace = ?');
          for (const row of rows.iterate(owner)) inspect.check(row);
        }
        if (assets) registry.register(now.active ? readRelease(version.get(now.active)) : null, candidate);
        let previous = now.previous;
        if (hash !== now.active) {
          migration.reset();
          const { proved, fallback } = health;
          // A second update can arrive before the first candidate has
          // passed monitoring. Retain the proven fallback in that case.
          const keep =
            assets && !proved && fallback && fallback === now.previous && hash !== fallback ? fallback : now.active;
          previous = keep;
          if (upgrade && keep && keep === now.active && !pg && now.tracking)
            capturePrivateRestore(db, owner, now, hash, repair);
          db.prepare('UPDATE site SET previous=?, active=? WHERE id=1').run(keep, hash);
          save.run(
            now.generation + 1,
            JSON.stringify({
              fallback: keep === proved || keep === fallback ? keep : null,
              manual: !assets,
              ...(latest && health.quarantine ? { quarantine: health.quarantine } : {})
            })
          );
        }
        if (latest)
          db.prepare('UPDATE site SET tracking = ? WHERE id=1').run(
            JSON.stringify(privateTracking(latest, hash, now, previous))
          );
        if (repair) {
          const quarantine = [
            ...new Set([...(repair.quarantine ?? []), repair.failed, repair.incident].filter(Boolean))
          ].slice(-8);
          save.run(
            now.generation + 1,
            JSON.stringify({
              fallback: hash !== now.active ? protection().fallback : null,
              confirmations: 0,
              quarantine,
              status: 'waiting',
              active: hash,
              at: new Date().toISOString()
            })
          );
        }
        db.exec(
          'DELETE FROM releases WHERE hash NOT IN (SELECT active FROM site UNION SELECT previous FROM site WHERE previous IS NOT NULL); COMMIT;'
        );
        return hash;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }
  }

  // Compare the entire snapshot under the same lock as the release switch.
  // Only an observed good predecessor can be promoted. A failed release
  // remains quarantined for sync even after subsequent healthy probes.
  function recordHealth(expected, prior, result) {
    db.exec('BEGIN IMMEDIATE');
    try {
      same();
      const current = pointer();
      if (
        JSON.stringify(current) !== JSON.stringify(expected) ||
        JSON.stringify(protection()) !== JSON.stringify(prior)
      ) {
        db.exec('ROLLBACK');
        return false;
      }
      const rollback = result.status === 'rolled_back';
      if (rollback) {
        ensure(
          !prior.manual &&
            prior.failures >= 1 &&
            current.previous &&
            prior.fallback === current.previous &&
            current.previous !== prior.failed
        );
        readRelease(version.get(current.previous));
        migration.reset();
        db.prepare('UPDATE site SET previous=active, active=previous WHERE id=1').run();
      }
      save.run(current.generation + Number(rollback), JSON.stringify(result));
      db.exec('COMMIT');
      return true;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function dismissRecoveryPoint(id) {
    db.exec('BEGIN IMMEDIATE');
    try {
      same();
      const state = pointer(),
        prior = protection();
      ensure(!pg && !state.binding && state.previous, 'Private restore unavailable.');
      const event = dismissPrivateRestore(db, owner, state, id, prior);
      save.run(state.generation + 1, JSON.stringify(prior));
      db.exec('COMMIT');
      return event;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  function restorePrivate(id) {
    db.exec('BEGIN IMMEDIATE');
    try {
      same();
      const state = pointer(),
        prior = protection();
      ensure(!pg && !state.binding && state.previous, 'Private restore unavailable.');
      const event = swapPrivateRestore(db, owner, state, id, prior);
      readRelease(version.get(event.release));
      migration.reset();
      // An in-flight check cannot commit across the new generation.
      // Require fresh evidence for a passed repair and keep any hold.
      const candidate = prior.candidate;
      if (candidate?.state === 'passed') {
        candidate.state = 'pending';
        delete candidate.checkedAt;
      }
      save.run(
        state.generation + 1,
        JSON.stringify({
          ...(event.dataOnly
            ? {
                candidate,
                fallback: prior.fallback,
                manual: prior.manual,
                failed: prior.failed,
                failedAt: prior.failedAt,
                failureReason: prior.failureReason,
                incident: prior.incident
              }
            : { manual: true }),
          confirmations: 0,
          status: 'waiting',
          active: event.release,
          at: event.at,
          quarantine: prior.quarantine
        })
      );
      db.exec('COMMIT');
      return event;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  return {
    origin,
    current,
    recoveryPoint: () => !pg && recoveryPoint(db, owner, pointer(), protection()),
    dismissRecoveryPoint,
    restorePrivate,
    status,
    activate,
    admin,
    pointer,
    protection,
    recordHealth,
    observeSave: saveObserver(db, pointer),
    observeJourney: journeyObserver(db, pointer),
    release: hash => readRelease(version.get(hash)),
    dir,
    bind: (expected, value) =>
      ensure(
        db
          .prepare('UPDATE site SET binding = ? WHERE id = 1 AND binding IS ? AND active IS ?')
          .run(JSON.stringify(value), expected.binding, expected.active).changes === 1,
        'Site registration changed.'
      ),
    publish,
    migrate,
    backfill: migration.advance,
    backup: dir => snapshot(db, dir, false, pg ? { pg, owner, marker } : null),
    close: () => {
      db.close();
      return pg?.close();
    }
  };
}
