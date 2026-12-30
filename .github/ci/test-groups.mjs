import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Keep the timing-sensitive checks off busy browser workers. Spread the
// longest suites across machines and keep both Swift fixtures together.
const suites = {
  quality: ['ai-practices-workflow', 'browser-verification', 'customer-outcome', 'folder-access', 'goal-delivery'],
  delivery: ['accepted-examples', 'customer-lifecycle', 'outcome-evals', 'upgrade-writes'],
  review: ['verified-candidate', 'integration-readiness', 'site-monitor'],
  browser: ['customer-browser', 'private-delivery-path', 'private-upgrade', 'upgrade-browser'],
  native: ['app-connector', 'app-checks', 'semantic-resolution', 'incremental-repair']
};

export function testGroups(names = readdirSync('test')) {
  const files = names.filter(name => !name.startsWith('.') && name.endsWith('.test.mjs')).sort();
  const remaining = new Set(files);
  const groups = new Map();
  for (const [group, cases] of Object.entries(suites)) {
    const assigned = cases.map(name => {
      const file = name + '.test.mjs';
      if (!remaining.delete(file)) throw Error('Missing or duplicated test assignment: ' + file);
      return 'test/' + file;
    });
    groups.set(group, assigned);
  }
  const workers = [...groups.keys()].filter(name => name !== 'quality');
  // Adding a test should not reshuffle any existing machine's workload.
  for (const file of remaining) {
    const bucket = createHash('sha256').update(file).digest().readUInt32BE();
    groups.get(workers[bucket % workers.length]).push('test/' + file);
  }
  return groups;
}

export function runFiles(files, concurrency, options = {}) {
  const result = spawnSync(
    process.execPath,
    [
      '--test',
      '--test-concurrency=' + concurrency,
      '--test-reporter=spec',
      '--test-reporter-destination=stdout',
      '--test-reporter=' + new URL('./check-skips.mjs', import.meta.url).href,
      '--test-reporter-destination=stderr',
      ...files
    ],
    options
  );
  if (result.error) throw result.error;
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const group = process.argv[2];
  const files = testGroups().get(group);
  if (!files?.length) throw Error('Expected a non-empty macOS test group.');
  const concurrency = group === 'quality' ? 1 : 2;
  console.log('Running %d test files in %s', files.length, group);
  const result = runFiles(files, concurrency, { stdio: 'inherit' });
  process.exitCode = result.status ?? 1;
}
