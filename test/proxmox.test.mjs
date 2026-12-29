import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  rmSync,
  realpathSync,
  readFileSync,
  existsSync,
  symlinkSync,
  renameSync,
  writeFileSync
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { guestSandbox, guestWorkspace } from '../lib/guest.mjs';
import { goalTestProfile } from '../lib/verification.mjs';

function temporary(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'peyton-debian-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('guest startup rejects missing, empty, redirected or uninitialized volumes', t => {
  const root = temporary(t);
  assert.throws(() => guestWorkspace(root));
  const old = process.umask(0o077);
  try {
    guestWorkspace(root, true);
  } finally {
    process.umask(old);
  }
  const { dataDir } = guestWorkspace(root);
  assert.throws(() => guestWorkspace(root, true));
  const path = join(dataDir, 'peyton.sqlite');
  renameSync(path, path + '.old');
  assert.throws(() => guestWorkspace(root));
  assert.equal(existsSync(path), false);
  writeFileSync(path, '', { mode: 0o600 });
  assert.throws(() => guestWorkspace(root));
  const corrupt = Buffer.alloc(8192, 65);
  writeFileSync(path, corrupt);
  assert.throws(() => guestWorkspace(root));
  assert.deepEqual(readFileSync(path), corrupt);
  rmSync(path);
  symlinkSync(path + '.old', path);
  assert.throws(() => guestWorkspace(root));
});

test('only the guest runtime and read-only project are bound, with isolated network, process and scratch namespaces', () => {
  const args = guestSandbox('/demo', goalTestProfile().commands[0].argv);
  assert.deepEqual(args.slice(-5), ['--chdir', '/source', '--', '/usr/bin/node', '--test']);
  assert.ok(args.includes('--clearenv') && args.includes('--unshare-user') && args.includes('--unshare-all'));
  assert.equal(args.includes('--bind'), false);
  assert.equal(args.includes('--share-net'), false);
  assert.equal(args[args.indexOf('/demo') - 1], '--ro-bind');
});
test(
  'Debian guest runs real offline Python and Node checks without workspace writes or host data',
  { skip: process.platform !== 'linux' || !existsSync('/usr/bin/bwrap') },
  t => {
    const root = temporary(t);
    const outside = temporary(t);
    const privateFile = join(outside, 'private');
    writeFileSync(privateFile, 'private');
    writeFileSync(
      join(root, 'test_guest.py'),
      `import unittest,os
class Guest(unittest.TestCase):
 def test_isolated(self):
  self.assertFalse(os.path.exists('${privateFile}'))
  with self.assertRaises(OSError): open("new","w")
`
    );
    writeFileSync(
      join(root, 'guest.test.cjs'),
      `require("node:test")("isolated",()=>{
 const fs=require("node:fs"),a=require("node:assert/strict");
 a.equal(fs.existsSync('${privateFile}'),false);
 a.equal(process.env.SAMPLE_SECRET,undefined);
 a.throws(()=>fs.writeFileSync("new",""));
 a.ok(Object.values(require("node:os").networkInterfaces()).flat().every(address=>address.internal));
})`
    );
    for (const runtime of ['python', 'node']) {
      execFileSync('/usr/bin/bwrap', guestSandbox(root, goalTestProfile(runtime).commands[0].argv), {
        env: { SAMPLE_SECRET: 'test' },
        timeout: 15000
      });
    }
    assert.equal(existsSync(join(root, 'new')), false);
  }
);

test('dashboard exposes just the active site origin for a matching verified Personal delivery', async t => {
  const { guestSites } = await import('../lib/guest-sites.mjs');
  const { DatabaseSync } = await import('node:sqlite');
  const { mkdirSync, chmodSync } = await import('node:fs');
  const root = temporary(t);
  const site = join(root, 'notes');
  const registry = join(root, '.bindings');
  const origin = 'https://notes.example.test';
  function setup(folder, name, sql, args) {
    mkdirSync(folder);
    const path = join(folder, name);
    const db = new DatabaseSync(path);
    chmodSync(path, 0o600);
    db.exec(sql);
    db.prepare('INSERT INTO ' + (folder === site ? 'site' : 'slots') + ' VALUES (?,?,?,?)').run(...args);
    db.close();
  }
  setup(registry, 'sites.sqlite', 'CREATE TABLE slots(dir,origin,root,mode)', [site, origin, 'root', 'auto']);
  setup(site, 'site.sqlite', 'CREATE TABLE site(id,origin,active,tracking)', [
    1,
    origin,
    'active',
    JSON.stringify({ id: 'updated', rootId: 'root', runId: 'run', release: 'active', delivery: 'hash' })
  ]);
  const p = { id: 'updated', workspace: 'personal', goalSelfHosted: true };
  const m = { status: 'finished', runId: 'run', delivery: { hash: 'hash' } };
  const store = { get: table => (table === 'projects' ? p : m) };
  assert.deepEqual(guestSites(store, root), { updated: origin });
  p.workspace = 'work';
  assert.deepEqual(guestSites(store, root), {});
  p.workspace = 'personal';
  m.delivery.hash = 'unconfirmed';
  assert.deepEqual(guestSites(store, root), {});
});

test(
  'Linux rejects a current writer but recovers a reused PID from a previous boot',
  { skip: process.platform !== 'linux' },
  async t => {
    const root = temporary(t);
    const { acquireServerLock } = await import('../lib/server/lock.mjs');
    const path = join(root, '.server.lock');
    writeFileSync(path, JSON.stringify({ pid: process.pid, bootId: 'previous-boot' }));
    assert.equal(acquireServerLock(root), path);
    assert.throws(() => acquireServerLock(root), /already running/);
  }
);
