import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Keep the timing-sensitive checks off busy browser workers. Spread the
// longest suites across machines and keep both Swift fixtures together.
const suites = {
  quality: ['ai-practices-workflow', 'browser-verification', 'customer-outcome'],
  delivery: ['accepted-examples', 'customer-lifecycle'],
  review: ['verified-candidate', 'goal-delivery', 'outcome-evals'],
  browser: [
    'customer-browser',
    'private-delivery-path',
    'private-upgrade',
    'upgrade-browser',
    'site-monitor',
    'incremental-repair'
  ],
  native: ['app-connector', 'app-checks']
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
  let index = 0;
  for (const file of remaining) groups.get(workers[index++ % workers.length]).push('test/' + file);
  return groups;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const group = process.argv[2];
  const files = testGroups().get(group);
  if (!files?.length) throw Error('Expected a non-empty macOS test group.');
  const concurrency = group === 'quality' ? 1 : 2;
  console.log('Running %d test files in %s', files.length, group);
  const result = spawnSync(process.execPath, ['--test', '--test-concurrency=' + concurrency, ...files], {
    stdio: 'inherit'
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
