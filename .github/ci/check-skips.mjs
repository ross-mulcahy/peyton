import { relative } from 'node:path';

const missingPostgres = 'Add PostgreSQL binaries to PATH to run the disposable cluster.';
// Match the exact test, location and reason. A missing browser never qualifies.
const exceptions = [
  [
    'test/proxmox.test.mjs',
    'Debian guest runs real offline Python and Node checks without workspace writes or host data',
    true
  ],
  ['test/proxmox.test.mjs', 'Linux rejects a current writer but recovers a reused PID from a previous boot', true],
  [
    'test/hosted-postgres.test.mjs',
    'real PostgreSQL migration, race-safe revisions, rollback, portable backup, restart and fail-closed routing',
    missingPostgres
  ],
  [
    'test/proxmox-site-backup.test.mjs',
    'a live PostgreSQL site exports a verified portable copy and an outage preserves it',
    missingPostgres
  ]
];

export default async function* checkSkips(events) {
  const remaining = [...exceptions];
  for await (const { type, data } of events) {
    if (type !== 'test:pass' || data.skip === undefined) continue;
    const file = relative(process.cwd(), data.file ?? '');
    const index = remaining.findIndex(
      ([path, name, reason]) => path === file && name === data.name && reason === data.skip && data.nesting === 0
    );
    if (index >= 0) remaining.splice(index, 1);
    else {
      process.exitCode = 1;
      yield 'Unexpected skipped test in ' + file + ' — ' + data.name + '\n';
    }
  }
}
