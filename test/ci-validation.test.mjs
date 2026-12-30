import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { testGroups } from '../.github/ci/test-groups.mjs';

const workflow = readFileSync(new URL('../.github/workflows/validate.yml', import.meta.url), 'utf8');
const { scripts } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('RL-08 · the macOS matrix runs every npm test file exactly once, including new files', () => {
  assert.equal(scripts.test, 'node --test test/*.test.mjs');
  const matrix = workflow.match(/^ +group: \[([^\]]+)\]/m)[1].split(', ');
  const names = readdirSync(new URL('../test/', import.meta.url));
  for (const input of [names, [...names, 'future-check.test.mjs', 'unrelated.mjs']]) {
    const groups = testGroups(input);
    assert.deepEqual(matrix, [...groups.keys()]);
    const expected = input.filter(name => /^[^.].*\.test\.mjs$/.test(name)).map(name => 'test/' + name);
    assert.deepEqual(matrix.flatMap(name => groups.get(name)).sort(), expected.sort());
    assert.ok(groups.get('native').includes('test/app-connector.test.mjs'));
    assert.ok(groups.get('native').includes('test/app-checks.test.mjs'));
  }
  assert.throws(() => testGroups(names.filter(name => name !== 'app-connector.test.mjs')), /Missing/);
});

test('RL-08 · hosted validation retains every local validation stage and requires the complete matrix', () => {
  const stages = [...workflow.matchAll(/^ +run: (npm run .+|node \.github\/ci\/test-groups\.mjs .+)$/gm)].map(
    ([, command]) => (command.startsWith('node ') ? 'npm test' : command)
  );
  assert.equal(stages.join(' && '), scripts.validate);
  assert.match(workflow, /fail-fast: false/);
  assert.match(workflow, /needs: checks\n/);
  assert.match(workflow, /RESULT: \$\{\{ needs\.checks\.result \}\}/);
  assert.match(workflow, /run: test "\$RESULT" = success/);
  assert.doesNotMatch(workflow, /continue-on-error:/);
});
