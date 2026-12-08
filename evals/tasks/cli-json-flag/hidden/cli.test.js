import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const bin = fileURLToPath(new URL('../bin/stats.js', import.meta.url));
const run = (...args) => spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8' });
test('text output unchanged', () => assert.equal(run('1', '2', '3').stdout.trim(), 'count=3 sum=6 mean=2'));
test('--json prints one JSON object in any position', () => { assert.deepEqual(JSON.parse(run('--json', '4', '6').stdout), { count: 2, sum: 10, mean: 5 }); assert.deepEqual(JSON.parse(run('4', '--json').stdout), { count: 1, sum: 4, mean: 4 }); });
test('non-numeric input exits 2 with a message on stderr', () => { const r = run('1', 'abc'); assert.equal(r.status, 2); assert.match(r.stderr, /abc/); assert.equal(r.stdout, ''); });
