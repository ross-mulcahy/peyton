import { lstatSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';

// The row is committed before the first rename. Removing it in the same
// transaction as the restored records chooses the new generation. If the
// process exits earlier, startup must put the old files back before serving.
const key = 'pending-artifact-restore';
function directoryExists(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw Error('Expected a regular restore directory.');
  return !!stat;
}

export function prepareRestore(db, directory, id) {
  const hadRuns = directoryExists(join(directory, 'runs'));
  db.prepare('INSERT INTO local_settings(id,data) VALUES(?,?)').run(key, JSON.stringify({ id, hadRuns }));
  return hadRuns;
}

export function commitRestore(db) {
  db.prepare('DELETE FROM local_settings WHERE id=?').run(key);
}

export function recoverRestore(db, directory) {
  const marker = db.prepare('SELECT data FROM local_settings WHERE id=?').get(key);
  if (!marker) return;
  const { id, hadRuns } = JSON.parse(marker.data);
  if (typeof hadRuns !== 'boolean' || !/^[a-f0-9-]{36}$/.test(id))
    throw Error('Invalid restore journal. Preserve the workspace for recovery.');
  const stage = join(directory, '.restore-' + id);
  const next = join(stage, 'runs');
  const current = join(directory, 'runs');
  const backups = join(directory, 'backups');
  const previous = join(backups, id + '-previous-artifacts');
  if (!directoryExists(stage) || !directoryExists(backups))
    throw Error('Restore staging directory missing. Preserve the workspace for recovery.');
  if (!directoryExists(next)) {
    // Undo installation. Repeating recovery after either rename is safe.
    if (hadRuns && !directoryExists(previous))
      throw Error('Previous artifacts missing. Preserve the workspace for recovery.');
    renameSync(current, next);
  }
  if (hadRuns && directoryExists(previous)) {
    if (directoryExists(current))
      throw Error('Restore found unexpected current artifacts. Preserve both copies for recovery.');
    renameSync(previous, current);
  }
  if (directoryExists(current) !== hadRuns) throw Error('Restore recovery could not confirm the original artifacts.');
  commitRestore(db);
  rmSync(stage, { recursive: true, force: true });
}
