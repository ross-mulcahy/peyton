import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore } from '../lib/store.mjs';
import { guestWorkspace } from '../lib/guest.mjs';
import { guestSnapshot } from '../scripts/proxmox/backup.mjs';

function workspace(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'peyton-guest-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, 'guest');
  const data = join(state, 'data');
  const archive = join(root, 'snapshot');
  const restored = join(root, 'staging');
  const lock = join(data, '.server.lock');
  const builds = join(state, 'builds');
  mkdirSync(state, { mode: 0o700 });
  const mask = process.umask(0o077);
  try {
    guestWorkspace(state, true);
  } finally {
    process.umask(mask);
  }
  const store = createStore(data);
  store.put('projects', { id: 'demo', name: 'Lab' });
  store.close();
  writeFileSync(join(data, 'connections.private.json'), '{"test":true}', { mode: 0o600 });
  writeFileSync(join(builds, 'run'), Buffer.alloc(350000, 1));
  chmodSync(join(builds, 'run'), 0o750);
  const offline = () => {};
  const backup = (check = offline) => guestSnapshot(['backup', archive], state, check);
  const restore = (check = offline) => guestSnapshot(['restore', archive, restored], state, check);
  return { root, state, data, archive, restored, lock, builds, backup, restore };
}

test('offline copy retains guest credentials, empty directories, executable bits and valid SQLite history', t => {
  const { root, state, data, archive, restored, lock, builds, backup, restore } = workspace(t);
  mkdirSync(join(builds, 'empty'));
  writeFileSync(join(root, 'outside'), 'external');
  backup();
  assert.equal(statSync(archive).mode & 0o777, 0o700);
  assert.equal(statSync(join(archive, 'manifest.json')).mode & 0o777, 0o600);
  assert.equal(existsSync(lock), false);
  assert.equal(existsSync(join(archive, 'state', 'data', '.server.lock')), false);
  assert.throws(() => backup(), { code: 'EEXIST' });
  writeFileSync(join(data, 'connections.private.json'), 'later');
  restore();
  assert.equal(readFileSync(join(restored, '.initialized'), 'utf8'), readFileSync(join(state, '.initialized'), 'utf8'));
  assert.equal(readFileSync(join(restored, 'data', 'connections.private.json'), 'utf8'), '{"test":true}');
  assert.equal(statSync(join(restored, 'data', 'connections.private.json')).mode & 0o777, 0o600);
  assert.deepEqual(readFileSync(join(restored, 'builds', 'run')), readFileSync(join(builds, 'run')));
  assert.equal(statSync(join(restored, 'builds', 'run')).mode & 0o777, 0o750);
  assert.ok(statSync(join(restored, 'builds', 'empty')).isDirectory());
  assert.equal(existsSync(join(restored, 'outside')), false);
  assert.equal(readFileSync(join(state, 'data', 'connections.private.json'), 'utf8'), 'later');
  assert.throws(() => restore(), { code: 'EEXIST' });
  const copy = createStore(join(restored, 'data'));
  try {
    assert.equal(copy.get('projects', 'demo').name, 'Lab');
  } finally {
    copy.close();
  }
});

test('refuses active services, changed status, stale locks and uncheckpointed data without stealing state', t => {
  const { data, archive, restored, lock, backup, restore } = workspace(t);
  const busy = () => {
    throw Error('running');
  };
  assert.throws(() => backup(busy), /running/);
  let count = 0;
  assert.throws(
    () =>
      backup(() => {
        if (++count === 2) busy();
      }),
    /running/
  );
  assert.equal(existsSync(archive), false);
  assert.equal(existsSync(lock), false);
  const wal = join(data, 'peyton.sqlite-wal');
  writeFileSync(wal, 'pending');
  assert.throws(() => backup(), /sidecars/);
  assert.equal(readFileSync(wal, 'utf8'), 'pending');
  rmSync(wal);
  backup();
  assert.throws(() => restore(busy), /running/);
  writeFileSync(lock, 'do not remove');
  assert.throws(() => restore(), { code: 'EEXIST' });
  assert.equal(existsSync(restored), false);
  assert.equal(readFileSync(lock, 'utf8'), 'do not remove');
});

test('rejects links, unsafe destinations, missing state and bad databases', t => {
  const { root, state, data, archive, lock, builds, backup } = workspace(t);
  const unchecked = (...args) => guestSnapshot(args, state, () => {});
  assert.throws(() => unchecked('backup', join(builds, 'backup')), /separate/);
  assert.throws(() => unchecked('restore', archive, state), /separate/);
  assert.throws(() => unchecked('restore', archive, join(archive, 'restore')), /separate/);
  assert.throws(() => unchecked('backup', 'relative'), /separate/);
  const alias = join(root, 'alias');
  symlinkSync(root, alias);
  assert.throws(() => unchecked('backup', join(alias, 'snapshot')), /without links/);
  const file = join(builds, 'bad');
  symlinkSync(root, file);
  assert.throws(() => backup(), /without links/);
  rmSync(file);
  linkSync(join(data, 'connections.private.json'), file);
  assert.throws(() => backup(), /without links/);
  rmSync(file);
  writeFileSync(join(data, 'peyton.sqlite'), 'not SQLite');
  assert.throws(() => backup(), /database/);
  rmSync(join(data, 'peyton.sqlite'));
  assert.throws(() => backup(), { code: 'ENOENT' });
  assert.equal(existsSync(lock), false);
  assert.equal(existsSync(archive), false);
});

test('a replaced reservation invalidates the snapshot and leaves the new lock alone', t => {
  const { archive, lock, backup } = workspace(t);
  assert.throws(
    () =>
      backup(() => {
        if (!existsSync(lock)) return;
        rmSync(lock);
        writeFileSync(lock, 'different owner');
      }),
    /lock changed/
  );
  assert.equal(readFileSync(lock, 'utf8'), 'different owner');
  assert.equal(existsSync(archive), false);
});

test('restore inventories trusted snapshot entries, detects altered content, modes and added files', t => {
  const { archive, restored, restore, backup } = workspace(t);
  backup();
  const file = join(archive, 'state', 'builds', 'run');
  chmodSync(file, 0o700);
  assert.throws(() => restore(), /manifest/);
  chmodSync(file, 0o750);
  const extra = join(archive, 'state', 'extra');
  writeFileSync(extra, 'unlisted');
  assert.throws(() => restore(), /manifest/);
  rmSync(extra);
  symlinkSync(file, extra);
  assert.throws(() => restore(), /without links/);
  rmSync(extra);
  writeFileSync(file, Buffer.alloc(350000, 2));
  assert.throws(() => restore(), /manifest/);
  assert.equal(existsSync(restored), false);
});

test('restoring to staging on a clean replacement guest does not create its live data directory', t => {
  const { state, restored, restore, backup } = workspace(t);
  backup();
  rmSync(state, { recursive: true });
  restore();
  assert.equal(existsSync(state), false);
  assert.ok(existsSync(join(restored, 'data', 'peyton.sqlite')));
});
