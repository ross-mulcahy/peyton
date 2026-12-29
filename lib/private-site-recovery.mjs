// Private sites have a single coordinator. A portable backup rotates owner
// keys and intentionally drops local state. Here we need the exact opposite:
// a byte-for-byte, same-site checkpoint that expires BEFORE the next write.
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, constants as sqlite } from 'node:sqlite';

const limit = 32 * 1024 * 1024;
const hash = data => createHash('sha256').update(data).digest('hex');
const ensure = ok => {
  if (!ok) throw Error('Private database recovery evidence is incomplete.');
};
const absent = path => !lstatSync(path, { throwIfNoEntry: false });
const sidecars = ['-journal', '-wal', '-shm'];
const quiet = file => sidecars.every(suffix => absent(file + suffix));
const reads = new Set([sqlite.SQLITE_READ, sqlite.SQLITE_FUNCTION, sqlite.SQLITE_SELECT, sqlite.SQLITE_RECURSIVE]);

function identity(path, folder = false) {
  const stat = lstatSync(path, { bigint: true });
  ensure(
    stat.uid === BigInt(process.getuid()) &&
      !(stat.mode & 0o077n) &&
      realpathSync(path) === path &&
      (folder ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n)
  );
  return { key: stat.dev + ':' + stat.ino, size: Number(stat.size), stamp: stat.mtimeNs };
}

function sync(dir) {
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function save(dir, path, bytes, beforeRename = undefined) {
  const temp = join(dir, randomUUID() + '.new');
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    ensure(hash(readFileSync(temp)) === hash(bytes));
    if (!absent(path)) identity(path);
    beforeRename?.();
    renameSync(temp, path);
    sync(dir);
  } finally {
    if (!absent(temp)) unlinkSync(temp);
  }
}

// A WAL database deserialized into RAM requires rollback-journal mode.
// Change just those format flags in the throwaway copy, never on disk.
function inspect(bytes, check) {
  const copy = new DatabaseSync(':memory:');
  try {
    const image = Buffer.from(bytes);
    if (image[18] === 2 && image[19] === 2) image[18] = image[19] = 1;
    copy.deserialize(image);
    copy.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON');
    if (copy.prepare('PRAGMA integrity_check(1)').get().integrity_check !== 'ok') return false;
    if (check) check(copy);
    return true;
  } catch (error) {
    if (!check && [11, 26].includes(error.errcode)) return false;
    throw error;
  } finally {
    copy.close();
  }
}

// Only repair an isolated corrupt byte, a damaged SQLite signature or
// one fully zeroed data page with the entire rest of the file intact.
// A valid newer file, size change, ambiguous damage or unreadable volume
// must never be treated as an invitation to roll customer data back.
function localDamage(bytes, backup) {
  if (bytes.length !== backup.length) return false;
  const first = bytes.findIndex((b, i) => backup[i] !== b);
  if (first < 0) return false;
  const after = first < 16 ? 16 : first + 1;
  if (bytes.subarray(after).equals(backup.subarray(after))) return true;
  // Read page size from the sealed image. Never infer freshness from the
  // damaged header or roll back across a change to the transaction counter.
  const size = backup.readUInt16BE(16);
  const pageSize = size === 1 ? 65536 : size;
  if (pageSize < 512 || (pageSize & (pageSize - 1)) !== 0 || bytes.length % pageSize !== 0 || first < pageSize)
    return false;
  const start = Math.floor(first / pageSize) * pageSize;
  const end = start + pageSize;
  return bytes.subarray(start, end).every(b => b === 0) && bytes.subarray(end).equals(backup.subarray(end));
}

export function privateDatabase(store, dir, record) {
  const { projectId, workspace, path } = record;
  const origin = 'https://' + projectId + '.invalid';
  const id = 'private-site-checkpoint:' + projectId;
  const file = join(dir, 'site.sqlite'),
    ownerPath = join(dir, 'owner.key');
  const folder = join(dir, 'recovery');
  const slotPath = slot => join(folder, 'checkpoint-' + slot + '.sqlite');
  const seal = () => store.db.prepare('SELECT data FROM local_settings WHERE id=?').get(id);
  const owner = () => {
    ensure(identity(ownerPath).size === 64);
    return hash(readFileSync(ownerPath));
  };
  const validCopy = (bytes, evidence) =>
    inspect(bytes, db => {
      const site = db.prepare('SELECT * FROM site WHERE id=1').get();
      ensure(site.origin === origin && site.owner === owner() && site.active === evidence.release && !site.binding);
      const tracking = JSON.parse(site.tracking);
      ensure(tracking.id === evidence.objective && tracking.release === site.active);
      const health = JSON.parse(db.prepare('SELECT data FROM recovery WHERE id=1').get().data);
      ensure(health.status === 'healthy' && health.active === site.active && health.proved === site.active);
      for (const key of [site.active, site.previous].filter(Boolean))
        ensure(hash(db.prepare('SELECT assets FROM releases WHERE hash=?').get(key).assets) === key);
    });
  const disarm = () => {
    ensure(!store.db.isTransaction);
    store.db.prepare('DELETE FROM local_settings WHERE id=?').run(id);
    ensure(!seal());
  };
  identity(dir, true);
  for (const suffix of sidecars) if (!absent(file + suffix)) identity(file + suffix);
  let initial = identity(file);
  let previousSlot = record.databaseProtection?.slot;
  let db,
    armed = false,
    protectedFile;
  // A sealed primary changed on disk despite no authorized SQL mutations.
  // Refuse writes until the monitor drops the listener and cached pages.
  const changed = () => {
    if (!armed) return false;
    try {
      const current = identity(file);
      // Linux can give two writes the same timestamp. Check the actual
      // checkpointed bytes before releasing the write barrier, even then.
      return (
        current.key !== initial.key ||
        current.size !== protectedFile.size ||
        current.stamp !== protectedFile.stamp ||
        hash(readFileSync(file)) !== protectedFile.hash
      );
    } catch {
      return true;
    }
  };
  return {
    // Called before opening any SQLite handle or starting the listener, under
    // the coordinator workspace lock and per-project deployment exclusion.
    recover() {
      const row = seal();
      if (!row) return;
      const proof = JSON.parse(row.data);
      if (
        initial.key !== proof.source ||
        initial.size !== proof.size ||
        initial.size > limit ||
        record.stopped ||
        proof.workspace !== workspace ||
        proof.path !== path ||
        proof.projectId !== projectId ||
        proof.release !== record.active ||
        proof.objective !== record.objectiveId ||
        record.databaseProtection?.status !== 'verified' ||
        proof.checkedAt !== record.databaseProtection.checkedAt ||
        proof.release !== record.databaseProtection.release ||
        proof.slot !== record.databaseProtection.slot ||
        ![0, 1].includes(proof.slot)
      )
        return;
      const bytes = readFileSync(file);
      if (hash(bytes) === proof.hash || inspect(bytes, null)) return;
      ensure(quiet(file) && identity(folder, true).key === proof.folder);
      const from = slotPath(proof.slot);
      ensure(identity(from).size === proof.size);
      const backup = readFileSync(from);
      ensure(hash(backup) === proof.hash && localDamage(bytes, backup) && validCopy(backup, proof));
      const recoveryId = randomUUID();
      const damaged = join(folder, 'damaged-' + recoveryId + '.sqlite');
      save(folder, damaged, bytes);
      save(dir, file, backup, () => {
        ensure(
          quiet(file) &&
            identity(folder, true).key === proof.folder &&
            identity(file).key === initial.key &&
            readFileSync(file).equals(bytes) &&
            seal()?.data === row.data
        );
        disarm();
      });
      initial = identity(file);
      return {
        id: recoveryId,
        at: new Date().toISOString(),
        snapshotAt: proof.checkedAt,
        release: proof.release,
        status: 'restored'
      };
    },
    attach(connection) {
      ensure(identity(file).key === initial.key);
      disarm();
      db = connection;
      db.exec('PRAGMA locking_mode=EXCLUSIVE; PRAGMA trusted_schema=OFF;');
      ensure(db.prepare('PRAGMA integrity_check(1)').get().integrity_check === 'ok');
    },
    changed,
    checkpoint(release, objective) {
      const checkedAt = new Date().toISOString();
      try {
        ensure(!db.isTransaction && !store.db.isTransaction && release && objective);
        ensure(
          Number(db.prepare('PRAGMA page_count').get().page_count) *
            Number(db.prepare('PRAGMA page_size').get().page_size) <=
            limit
        );
        ensure(db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy === 0);
        const bytes = Buffer.from(db.serialize());
        ensure(validCopy(bytes, { release, objective }));
        const current = identity(file);
        ensure(current.key === initial.key && bytes.length === current.size);
        const checksum = hash(bytes);
        ensure(hash(readFileSync(file)) === checksum);
        if (absent(folder)) mkdirSync(folder, { mode: 0o700 });
        const directory = identity(folder, true);
        const slot = previousSlot === 0 ? 1 : 0;
        save(folder, slotPath(slot), bytes);
        // Reinstalling the SQLite authorizer expires even previously prepared
        // statements. The coordinator uses synchronous=FULL and must commit the
        // invalidation before SQLite is allowed to compile a write.
        db.setAuthorizer(action => {
          if (armed && !reads.has(action)) {
            if (changed()) return sqlite.SQLITE_DENY;
            try {
              disarm();
              armed = false;
            } catch {
              return sqlite.SQLITE_DENY;
            }
          }
          return sqlite.SQLITE_OK;
        });
        store.put('local_settings', {
          id,
          projectId,
          workspace,
          path,
          source: current.key,
          size: current.size,
          folder: directory.key,
          release,
          objective,
          checkedAt,
          slot,
          hash: checksum
        });
        armed = true;
        previousSlot = slot;
        protectedFile = { size: current.size, stamp: current.stamp, hash: checksum };
        return { checkedAt, status: 'verified', release, slot };
      } catch {
        return { checkedAt, status: 'unavailable', release };
      }
    }
  };
}
