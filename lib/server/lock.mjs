import { openSync, writeFileSync, readFileSync, closeSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fail } from '../store.mjs';

// Single-writer lock for a data folder. Returns the lock path to remove on close.
export function acquireServerLock(dataDir) {
  const lockPath = join(dataDir, '.server.lock');
  let lock;
  try { lock = openSync(lockPath, 'wx', 0o600); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    let owner;
    try { owner = JSON.parse(readFileSync(lockPath, 'utf8')); }
    catch { throw fail('Cannot read the server lock. Stop Peyton before removing data/.server.lock.', 409); }
    let alive = true;
    try { process.kill(owner.pid, 0); } catch (error) { if (error.code === 'ESRCH') alive = false; }
    if (alive) throw fail('Peyton is already running with this data folder. Open its existing localhost page.', 409);
    unlinkSync(lockPath);
    lock = openSync(lockPath, 'wx', 0o600);
  }
  writeFileSync(lock, JSON.stringify({ pid: process.pid })); closeSync(lock);
  return lockPath;
}
