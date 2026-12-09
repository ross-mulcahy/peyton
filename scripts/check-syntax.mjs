// Syntax-checks every runtime source file with `node --check`.
// Covers server.mjs, lib/**/*.mjs, public/*.js, scripts/*.mjs and evals/*.mjs.
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
/** @type {[string, RegExp, boolean][]} */
const patterns = [
  ['.', /^server\.mjs$/, false],
  ['lib', /\.mjs$/, true],
  ['public', /\.js$/, false],
  ['scripts', /\.mjs$/, false],
  ['evals', /\.mjs$/, false]
];
const files = patterns
  .flatMap(([directory, pattern, recursive]) =>
    readdirSync(join(root, directory), { recursive, withFileTypes: true })
      .filter(entry => entry.isFile() && pattern.test(entry.name))
      .map(entry => relative(root, join(entry.parentPath, entry.name)))
  )
  .sort();
let failed = 0;
for (const file of files) {
  const result = spawnSync(process.execPath, ['--check', file], { cwd: root, stdio: 'inherit' });
  if (result.status !== 0) failed++;
}
if (failed) {
  console.error(`Syntax check failed in ${failed} of ${files.length} files.`);
  process.exit(1);
}
console.log(`Syntax OK in ${files.length} files.`);
