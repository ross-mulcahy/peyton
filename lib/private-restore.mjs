import { randomUUID } from 'node:crypto';
import { fail } from './store.mjs';

const stale = () => fail('The recovery point has changed. Check the current app before restoring.', 409);
const exists = db => db.prepare("SELECT 1 FROM sqlite_schema WHERE name='private_restore' AND type='table'").get();
const sources = ['owner', 'records'];

// Only owner data and the exact prior release receipt. Keep the point in
// the same SQLite transaction as the switch, independent of the rotating
// crash recovery checkpoint. Never include it in a portable site export.
export function discardPrivateRestore(db) {
  db.exec(
    'DROP TABLE IF EXISTS private_restore; DROP TABLE IF EXISTS restore_owner; DROP TABLE IF EXISTS restore_records'
  );
}

export function capturePrivateRestore(db, owner, prior, next, undo = false) {
  if (!db.isTransaction || !prior.active || prior.active === next || !prior.tracking || prior.binding) throw stale();
  const tracking = JSON.parse(prior.tracking);
  if (tracking.release !== prior.active && tracking.previousChecks?.release !== prior.active) throw stale();
  discardPrivateRestore(db);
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
  for (const name of sources)
    db.prepare('CREATE TABLE restore_' + name + ' AS SELECT * FROM wp_peyton_' + name + ' WHERE workspace=?').run(
      owner
    );
}

export function recoveryPoint(db, owner, pointer) {
  if (!exists(db) || pointer.binding) return null;
  const row = db
    .prepare(
      'SELECT id,at,release,replacement,undo FROM private_restore WHERE workspace=? AND release=? AND replacement=?'
    )
    .get(owner, pointer.previous, pointer.active);
  return row ? { ...row, undo: !!row.undo } : null;
}

// Caller holds BEGIN IMMEDIATE and the project lock and has closed the old
// browser. Swap the points so a later save is recoverable too. Advance
// revisions rather than allowing a stale page to overwrite restored data.
export function swapPrivateRestore(db, owner, pointer, id) {
  const point = recoveryPoint(db, owner, pointer);
  if (!db.isTransaction || !point || point.id !== id) throw stale();
  const { tracking } = db.prepare('SELECT tracking FROM private_restore WHERE id=?').get(id);
  for (const name of sources) db.exec('ALTER TABLE restore_' + name + ' RENAME TO incoming_' + name);
  capturePrivateRestore(db, owner, pointer, point.release, !point.undo);
  for (const name of sources) {
    const source = 'incoming_' + name,
      table = 'wp_peyton_' + name;
    if (db.prepare('SELECT 1 FROM ' + source + ' WHERE workspace IS NOT ? LIMIT 1').get(owner)) throw stale();
    db.exec(`UPDATE ${source} SET revision = 1 + MAX(revision, COALESCE(
      (SELECT revision FROM ${table} WHERE workspace = ${source}.workspace AND slot = ${source}.slot), 0)), write_tag=''`);
    db.prepare('DELETE FROM ' + table + ' WHERE workspace=?').run(owner);
    db.exec('INSERT INTO ' + table + ' SELECT * FROM ' + source + '; DROP TABLE ' + source);
  }
  db.prepare('UPDATE site SET previous=active,active=previous,tracking=? WHERE id=1').run(tracking);
  return {
    id: point.id,
    at: new Date().toISOString(),
    snapshotAt: point.at,
    from: point.replacement,
    release: point.release,
    undo: point.undo
  };
}
