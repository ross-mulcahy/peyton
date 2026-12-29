import { lstatSync, realpathSync, mkdirSync, readdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createStore } from './store.mjs';

export const guestRoot = '/var/lib/peyton';

// Installation explicitly initializes an empty volume once. Service startup
// must never create a new workspace on a missing or mis-mounted volume.
export function guestWorkspace(root, initialize = false) {
  const check = (path, directory) => {
    const stat = lstatSync(path);
    if (
      realpathSync(path) !== path ||
      stat.uid !== process.getuid() ||
      stat.mode & 0o077 ||
      !(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1)
    )
      throw Error('Use a private guest workspace owned by the service account.');
  };
  const dataDir = join(root, 'data'),
    goalRoot = join(root, 'builds'),
    marker = join(root, '.initialized');
  check(root, true);
  if (initialize) {
    if (readdirSync(root).length) throw Error('Initialization requires an empty directory.');
    mkdirSync(goalRoot, { mode: 0o700 });
    mkdirSync(dataDir, { mode: 0o700 });
    createStore(dataDir).close();
    writeFileSync(marker, 'peyton-guest-v1\n', { flag: 'wx', mode: 0o600 });
  }
  check(marker, false);
  if (readFileSync(marker, 'utf8') !== 'peyton-guest-v1\n') throw Error('Invalid guest workspace.');
  check(goalRoot, true);
  check(dataDir, true);
  const path = join(dataDir, 'peyton.sqlite');
  check(path, false);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    // Catch damaged storage before opening the coordinator as a writer.
    const integrity = db.prepare('PRAGMA quick_check(1)').all();
    if (integrity.length !== 1 || integrity[0].quick_check !== 'ok')
      throw Error('Guest database integrity check failed. Preserve the workspace for recovery.');
    for (const table of ['runs', 'projects', 'tickets', 'local_settings'])
      db.prepare('SELECT id,data FROM ' + table + ' LIMIT 0').all();
  } finally {
    db.close();
  }
  return { dataDir, goalRoot };
}

// Only host-selected regression commands enter this sandbox. They get a
// read-only source tree, no host home, a private network and bounded scratch.
export function guestSandbox(root, argv) {
  return [
    '--unshare-all',
    '--unshare-user',
    '--die-with-parent',
    '--new-session',
    '--disable-userns',
    '--cap-drop',
    'ALL',
    '--clearenv',
    '--setenv',
    'HOME',
    '/tmp',
    '--setenv',
    'PATH',
    '/usr/bin',
    '--setenv',
    'LANG',
    'C.UTF-8',
    '--setenv',
    'TMPDIR',
    '/tmp',
    '--setenv',
    'PEYTON_TEST_OUTPUT_DIR',
    '/tmp',
    '--ro-bind',
    '/usr/lib',
    '/usr/lib',
    '--symlink',
    'usr/lib',
    '/lib',
    '--ro-bind-try',
    '/usr/lib64',
    '/usr/lib64',
    '--symlink',
    'usr/lib64',
    '/lib64',
    '--ro-bind',
    process.execPath,
    '/usr/bin/node',
    '--ro-bind',
    '/usr/bin/python3',
    '/usr/bin/python3',
    '--dev',
    '/dev',
    '--proc',
    '/proc',
    '--size',
    String(128 * 1024 * 1024),
    '--tmpfs',
    '/tmp',
    '--ro-bind',
    root,
    '/source',
    '--chdir',
    '/source',
    '--',
    argv[0] === process.execPath ? '/usr/bin/node' : argv[0],
    ...argv.slice(1)
  ];
}
