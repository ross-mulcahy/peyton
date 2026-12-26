// Offline guest recovery for a trusted local operator. The snapshot is
// private plaintext. Its manifest detects corruption, not a forged archive.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { guestRoot, guestWorkspace } from '../../lib/guest.mjs';

const usage = 'Usage: backup.mjs backup /new-snapshot | restore /snapshot /new-staging-directory';
const lock = 'data/.server.lock';
const database = 'data/peyton.sqlite';

function stopped() {
  const status = execFileSync(
    '/usr/bin/systemctl',
    ['show', 'peyton.service', '--property=LoadState,ActiveState,SubState'],
    { encoding: 'utf8', timeout: 5000 }
  )
    .trim()
    .split('\n');
  if (!['LoadState=loaded', 'ActiveState=inactive', 'SubState=dead'].every(s => status.includes(s)))
    throw Error('Stop peyton.service cleanly before backup or recovery.');
}

function directory(path) {
  if (realpathSync(path) !== path || !lstatSync(path).isDirectory())
    throw Error('Expected a real directory without links.');
}

function regular(path) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1) throw Error('Expected a regular file without links.');
  return stat;
}

// Enumerate disk entries ourselves, never take paths from the manifest.
// Stream large files and preserve modes inside a new private outer directory.
function inventory(root, destination = undefined, skipLock = false) {
  const entries = [];
  const device = lstatSync(root).dev;
  const buffer = Buffer.allocUnsafe(128 * 1024);
  function visit(relative) {
    const source = join(root, relative);
    const target = destination && join(destination, relative);
    const stat = lstatSync(source);
    if (stat.dev !== device || stat.mode & 0o7000) throw Error('Unexpected mount or special permission bits.');
    if (relative === lock) {
      if (skipLock) return;
      throw Error('Unexpected server lock in snapshot.');
    }
    if (['-journal', '-wal', '-shm'].some(s => relative === database + s))
      throw Error('SQLite sidecars present. Start and stop Peyton cleanly first.');
    const mode = stat.mode & 0o777;
    if (stat.isDirectory()) {
      if (target && relative) mkdirSync(target, { mode: 0o700 });
      if (relative) entries.push([relative, mode]);
      for (const name of readdirSync(source).sort()) visit(join(relative, name));
      if (target && relative) chmodSync(target, mode);
      return;
    }
    if (!stat.isFile() || stat.nlink !== 1) throw Error('Expected a regular file without links.');
    const input = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let output;
    try {
      const file = fstatSync(input);
      if (!file.isFile() || file.ino !== stat.ino || file.dev !== stat.dev) throw Error('Source changed.');
      if (target) output = openSync(target, 'wx', 0o600);
      const hash = createHash('sha256');
      let length;
      while ((length = readSync(input, buffer))) {
        const chunk = buffer.subarray(0, length);
        hash.update(chunk);
        if (target) writeFileSync(output, chunk);
      }
      entries.push([relative, mode, stat.size, hash.digest('hex')]);
    } finally {
      closeSync(input);
      if (output !== undefined) closeSync(output);
    }
    if (target) chmodSync(target, mode);
  }
  visit('');
  return JSON.stringify({ format: 'peyton-guest-v1', entries }) + '\n';
}

function verifyDatabase(copy) {
  guestWorkspace(copy);
  const path = join(copy, database);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = db.prepare('PRAGMA integrity_check').all();
    if (rows.length !== 1 || rows[0].integrity_check !== 'ok') throw Error('SQLite integrity check failed.');
  } finally {
    db.close();
    // An integrity check on the new copy may create these even in read-only mode.
    // The source inventory rejected any pre-existing sidecars.
    for (const suffix of ['-shm', '-wal']) rmSync(path + suffix, { force: true });
  }
}

export function guestSnapshot(args, state = guestRoot, check = stopped) {
  const [action, archive, staging] = args;
  const saving = action === 'backup';
  if (!((saving && args.length === 2) || (action === 'restore' && args.length === 3))) throw Error(usage);
  const destination = saving ? archive : staging;
  const paths = [state, archive, ...(saving ? [] : [staging])];
  for (const p of paths) {
    if (
      !p ||
      p === '/' ||
      resolve(p) !== p ||
      paths.filter(other => other === p || other.startsWith(p + '/')).length !== 1
    )
      throw Error('Use separate canonical absolute paths.');
  }
  check();
  directory(dirname(destination));
  const source = saving ? state : join(archive, 'state');
  const copy = saving ? join(destination, 'state') : destination;
  const manifest = join(archive, 'manifest.json');
  if (!saving) {
    directory(archive);
    regular(manifest);
  }
  directory(source);
  directory(join(source, 'data'));
  directory(join(source, 'builds'));
  regular(join(source, '.initialized'));
  regular(join(source, database));
  // Never reuse or steal a stale lock. Reserve the live folder while
  // stopped so even a manually launched server cannot begin a write.
  const path = join(state, lock);
  const reserve = saving || lstatSync(join(state, 'data'), { throwIfNoEntry: false });
  let descriptor;
  const owned = () => {
    const held = fstatSync(descriptor);
    const current = lstatSync(path, { throwIfNoEntry: false });
    return current?.dev === held.dev && current.ino === held.ino && current.nlink === 1;
  };
  if (reserve) {
    directory(join(state, 'data'));
    descriptor = openSync(path, 'wx', 0o600);
  }
  try {
    if (reserve) writeFileSync(descriptor, JSON.stringify({ pid: process.pid }));
    mkdirSync(destination, { mode: 0o700 });
    try {
      if (saving) mkdirSync(copy, { mode: 0o700 });
      const snapshot = inventory(source, copy, saving);
      if (!saving && snapshot !== readFileSync(manifest, 'utf8')) throw Error('Snapshot manifest mismatch.');
      verifyDatabase(copy);
      if (snapshot !== inventory(copy) || snapshot !== inventory(source, undefined, saving))
        throw Error('Snapshot changed or copy failed.');
      check();
      if (reserve && !owned()) throw Error('Workspace lock changed.');
      if (saving) writeFileSync(manifest, snapshot, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      rmSync(destination, { recursive: true, force: true });
      throw error;
    }
  } finally {
    if (reserve) {
      try {
        if (owned()) unlinkSync(path);
      } finally {
        closeSync(descriptor);
      }
    }
  }
}

if (import.meta.main) {
  try {
    if (process.platform !== 'linux' || !process.getuid())
      throw Error('Run on the Linux guest as the unprivileged peyton user.');
    guestSnapshot(process.argv.slice(2));
    console.log('Offline copy verified. Preserve its privacy. Peyton remains stopped.');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
