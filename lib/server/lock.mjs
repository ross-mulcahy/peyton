import { openSync, writeFileSync, readFileSync, closeSync, unlinkSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fail } from '../store.mjs';

// Single-writer lock for a data folder. Returns the lock path to remove on close.
export function acquireServerLock(dataDir) {
  const lockPath = join(dataDir, '.server.lock');
  // A Linux guest may receive the same PID after a power cycle.
  const bootId =
    process.platform === 'linux' ? readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() : undefined;
  let lock;
  try {
    lock = openSync(lockPath, 'wx', 0o600);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    let owner;
    let raw = '';
    try {
      raw = readFileSync(lockPath, 'utf8');
      owner = JSON.parse(raw);
    } catch {
      // A crash between creating and writing the lock leaves it empty. Treat an
      // empty lock older than a few seconds as stale rather than asking for manual removal.
      if (raw.trim() || Date.now() - statSync(lockPath).mtimeMs < 5000)
        throw fail('Cannot read the server lock. Stop Peyton before removing data/.server.lock.', 409);
      owner = { pid: -1 };
    }
    let alive = true;
    try {
      if (!(owner.pid > 0) || (bootId && owner.bootId && owner.bootId !== bootId))
        throw Object.assign(new Error('No owner'), { code: 'ESRCH' });
      process.kill(owner.pid, 0);
    } catch (error) {
      if (error.code === 'ESRCH') alive = false;
    }
    if (alive) throw fail('Peyton is already running with this data folder. Open its existing localhost page.', 409);
    unlinkSync(lockPath);
    lock = openSync(lockPath, 'wx', 0o600);
  }
  writeFileSync(lock, JSON.stringify({ pid: process.pid, bootId }));
  closeSync(lock);
  return lockPath;
}
