import { createHash, randomUUID } from 'node:crypto';
import { fail } from './store.mjs';

const stale = () => fail('The recovery point has changed. Check the current app before restoring.', 409);
const exists = (db, table = 'private_restore') =>
  db.prepare("SELECT 1 FROM sqlite_schema WHERE name=? AND type='table'").get(table);
const sources = ['owner', 'records'];
const normal = 'restore_';
const retained = 'restore_repair_';
const recordIndex = prefix =>
  'CREATE UNIQUE INDEX IF NOT EXISTS ' + prefix + 'identity ON ' + prefix + 'records(workspace,bucket,item_id)';

// Keep a revision floor for identities that disappear on restore, even
// after their last undo copy is dismissed. Store no titles, ids or values.
const revisionKey = (workspace, bucket, id) =>
  createHash('sha256')
    .update(JSON.stringify([workspace, bucket, id]))
    .digest('hex');
function rememberMissing(db, name, table, source) {
  db.exec('CREATE TABLE IF NOT EXISTS restore_floor (key TEXT PRIMARY KEY, revision INTEGER NOT NULL)');
  const record = name === 'records';
  const identity = record ? 'a.bucket=b.bucket AND a.item_id=b.item_id' : 'a.slot=b.slot';
  const columns = record ? 'a.bucket,a.item_id,' : '';
  const missing = (a, b) =>
    db
      .prepare(
        `SELECT a.rowid AS rowid, a.workspace, ${columns} a.revision FROM ${a} a
    WHERE NOT EXISTS (SELECT 1 FROM ${b} b WHERE a.workspace=b.workspace AND ${identity})`
      )
      .iterate();
  const keep = db.prepare(
    'INSERT INTO restore_floor VALUES(?,?) ON CONFLICT(key) DO UPDATE SET revision=MAX(revision,excluded.revision)'
  );
  for (const row of missing(table, source)) keep.run(revisionKey(row.workspace, row.bucket, row.item_id), row.revision);
  const floor = db.prepare('SELECT revision FROM restore_floor WHERE key=?');
  const advance = db.prepare('UPDATE ' + source + ' SET revision=? WHERE rowid=?');
  // Use the physical row identity for updating a snapshot. Slots may
  // have been reused between the two releases.
  for (const row of missing(source, table)) {
    const saved = floor.get(revisionKey(row.workspace, row.bucket, row.item_id));
    if (saved?.revision > row.revision) advance.run(saved.revision, row.rowid);
  }
}

// A record may be missing in the live app but still have a newer revision
// in either restore slot. Never let a page from that version write again.
export function createPrivateRevisionLookup(db) {
  if (exists(db)) db.exec(recordIndex(normal));
  return (owner, bucket, id) => {
    const floor =
      exists(db, 'restore_floor') &&
      db.prepare('SELECT revision FROM restore_floor WHERE key=?').get(revisionKey(owner, bucket, id));
    let revision = (floor?.revision ?? 0) + 1;
    for (const prefix of [normal, retained]) {
      if (!exists(db, prefix + 'records')) continue;
      const prior =
        bucket === undefined
          ? db.prepare('SELECT revision FROM ' + prefix + 'owner WHERE workspace=? AND slot=0').get(owner)
          : db
              .prepare('SELECT revision FROM ' + prefix + 'records WHERE workspace=? AND bucket=? AND item_id=?')
              .get(owner, bucket, id);
      if (prior) revision = Math.max(revision, prior.revision + 1);
    }
    if (!Number.isSafeInteger(revision) || revision < 1) throw stale();
    return revision;
  };
}

function drop(db, prefix) {
  for (const table of [prefix === normal ? 'private_restore' : 'restore_repair', ...sources.map(name => prefix + name)])
    db.exec('DROP TABLE IF EXISTS ' + table);
}

// Portable site exports must contain neither of the local points.
export function discardPrivateRestore(db) {
  drop(db, normal);
  drop(db, retained);
  db.exec('DROP TABLE IF EXISTS restore_floor');
}

function snapshot(db, prefix, owner) {
  for (const name of sources)
    db.prepare('CREATE TABLE ' + prefix + name + ' AS SELECT * FROM wp_peyton_' + name + ' WHERE workspace=?').run(
      owner
    );
  db.exec(recordIndex(prefix));
}

function capture(db, owner, prior, next, undo) {
  if (!db.isTransaction || !prior.active || prior.active === next || !prior.tracking || prior.binding) throw stale();
  const tracking = JSON.parse(prior.tracking);
  if (tracking.release !== prior.active && tracking.previousChecks?.release !== prior.active) throw stale();
  drop(db, normal);
  db.exec(
    'CREATE TABLE private_restore(id TEXT PRIMARY KEY, workspace TEXT, at TEXT, release TEXT, replacement TEXT, tracking TEXT, undo INTEGER)'
  );
  db.prepare('INSERT INTO private_restore VALUES(?,?,?,?,?,?,?)').run(
    randomUUID(),
    owner,
    new Date().toISOString(),
    prior.active,
    next,
    prior.tracking,
    Number(undo)
  );
  snapshot(db, normal, owner);
}

// Promote the rollback saves before the ordinary update snapshot is replaced.
// This slot keeps only owner data. It never gives a failed app permission to
// run. A subsequent unattended repair cannot evict an undismissed point.
export function capturePrivateRestore(db, owner, prior, next, repair) {
  if (!db.isTransaction || prior.binding) throw stale();
  if (repair?.failed && repair.failed === prior.previous && exists(db)) {
    const row = db
      .prepare('SELECT * FROM private_restore WHERE workspace=? AND release=? AND replacement=?')
      .get(owner, prior.active, prior.previous);
    if (row) {
      // The site's tracking receipt can still name the failed version.
      // Keep the actual working version's receipt for ordinary restore.
      prior = { ...prior, tracking: row.tracking };
      if (!exists(db, 'restore_repair')) {
        db.exec(
          'CREATE TABLE restore_repair(id TEXT PRIMARY KEY, workspace TEXT, at TEXT, undo INTEGER, failed TEXT, repair TEXT, retainedAt TEXT)'
        );
        db.prepare('INSERT INTO restore_repair VALUES(?,?,?,?,?,?,?)').run(
          randomUUID(),
          owner,
          row.at,
          row.undo,
          prior.previous,
          next,
          new Date().toISOString()
        );
        moveSnapshot(db, normal, retained);
        db.exec(recordIndex(retained));
      }
    }
  }
  capture(db, owner, prior, next, false);
}

function moveSnapshot(db, from, to) {
  db.exec('DROP INDEX IF EXISTS ' + from + 'identity');
  for (const name of sources) db.exec('ALTER TABLE ' + from + name + ' RENAME TO ' + to + name);
}

export function recoveryPoint(db, owner, pointer, health) {
  if (!exists(db) || pointer.binding || !pointer.previous) return null;
  const dataOnly = !!health.failed && health.failed === pointer.previous;
  const row =
    (!health.candidate || dataOnly) &&
    db
      .prepare(
        'SELECT id,at,release,replacement,undo FROM private_restore WHERE workspace=? AND release=? AND replacement=?'
      )
      .get(owner, dataOnly ? pointer.active : pointer.previous, dataOnly ? pointer.previous : pointer.active);
  const regular = row ? { ...row, id: dataOnly ? 'data-' + row.id : row.id, undo: !!row.undo, dataOnly } : null;
  if (!exists(db, 'restore_repair')) return regular;
  const copy = db
    .prepare('SELECT id,at,undo,failed,repair,retainedAt FROM restore_repair WHERE workspace=?')
    .get(owner);
  if (!copy) throw stale();
  const extra = {
    ...copy,
    id: 'repair-' + pointer.generation + '-' + copy.id,
    undo: !!copy.undo,
    release: pointer.active,
    replacement: pointer.previous,
    dataOnly: true,
    retained: true
  };
  if (!regular) return extra;
  if (dataOnly || regular.undo || (!extra.undo && extra.repair !== pointer.active))
    return { ...regular, alternate: extra };
  return { ...extra, alternate: regular };
}

export function selectRecoveryPoint(current, id) {
  const point = [current, current?.alternate].find(option => option && option.id === id);
  if (!point) throw stale();
  return point;
}

export function dismissPrivateRestore(db, owner, pointer, id, health) {
  const point = selectRecoveryPoint(recoveryPoint(db, owner, pointer, health), id);
  if (!db.isTransaction || !point.retained) throw stale();
  drop(db, retained);
  return {
    id,
    dismissed: true,
    at: new Date().toISOString(),
    snapshotAt: point.at,
    release: pointer.active,
    repair: point.repair,
    failed: point.failed,
    dataOnly: true
  };
}

// The caller holds the project lock and BEGIN IMMEDIATE. Replace only the
// chosen point with the current saves, leaving the other choice intact.
export function swapPrivateRestore(db, owner, pointer, id, health) {
  const point = selectRecoveryPoint(recoveryPoint(db, owner, pointer, health), id);
  if (!db.isTransaction) throw stale();
  const tracking = db.prepare('SELECT tracking FROM private_restore WHERE workspace=?').get(owner)?.tracking;
  const prefix = point.retained ? retained : normal;
  moveSnapshot(db, prefix, 'incoming_');
  db.exec(recordIndex('incoming_'));
  if (point.retained) {
    db.prepare('UPDATE restore_repair SET id=?,at=?,undo=? WHERE workspace=?').run(
      randomUUID(),
      new Date().toISOString(),
      Number(!point.undo),
      owner
    );
    snapshot(db, retained, owner);
    db.prepare('UPDATE private_restore SET id=? WHERE workspace=?').run(randomUUID(), owner);
  } else if (point.dataOnly) capture(db, owner, { ...pointer, tracking }, pointer.previous, !point.undo);
  else capture(db, owner, pointer, point.release, !point.undo);
  const other = point.retained ? normal : retained;
  for (const name of sources) {
    const source = 'incoming_' + name,
      table = 'wp_peyton_' + name;
    if (db.prepare('SELECT 1 FROM ' + source + ' WHERE workspace IS NOT ? LIMIT 1').get(owner)) throw stale();
    rememberMissing(db, name, table, source);
    // An intervening save can reuse a slot and recreate the original id
    // elsewhere. Advance past both copies of that exact record.
    const identity =
      name === 'records'
        ? 'bucket=incoming_records.bucket AND item_id=incoming_records.item_id'
        : 'slot=incoming_owner.slot';
    const revision = from =>
      `COALESCE((SELECT revision FROM ${from} WHERE workspace=${source}.workspace AND ${identity}), 0)`;
    const otherRevision = exists(db, other + name) ? revision(other + name) : '0';
    db.exec(`UPDATE ${source} SET revision = 1 + MAX(revision, ${revision(table)}, ${otherRevision}, COALESCE(
      (SELECT revision FROM ${table} WHERE workspace = ${source}.workspace AND slot = ${source}.slot), 0)), write_tag=''`);
    // Never import history offsets from the old copy into a new revision.
    if (name === 'owner')
      db.exec(`UPDATE incoming_owner SET (prior_one, prior_two, prior_three) = (
        SELECT payload, prior_one, prior_two FROM wp_peyton_owner
        WHERE workspace = incoming_owner.workspace AND slot = incoming_owner.slot
          AND revision = incoming_owner.revision - 1
      )`);
    db.prepare('DELETE FROM ' + table + ' WHERE workspace=?').run(owner);
    db.exec('INSERT INTO ' + table + ' SELECT * FROM ' + source + '; DROP TABLE ' + source);
  }
  if (!point.dataOnly)
    db.prepare('UPDATE site SET previous=active,active=previous,tracking=? WHERE id=1').run(tracking);
  return {
    id: point.id,
    at: new Date().toISOString(),
    snapshotAt: point.at,
    from: pointer.active,
    release: point.release,
    dataOnly: point.dataOnly,
    undo: point.undo,
    ...(point.retained && { repair: point.repair, failed: point.failed })
  };
}
