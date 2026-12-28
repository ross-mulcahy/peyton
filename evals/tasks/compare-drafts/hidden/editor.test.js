import test from 'node:test';
import assert from 'node:assert/strict';
import { compare } from '../src/editor.js';

test('quantities compare numerically but retain the chosen form value', () => {
  assert.deepEqual(compare('units', '8', ' 008 ', '11'), { conflict: false, value: '11', label: '"11"' });
  assert.deepEqual(compare('units', '8', '011', '11'), { conflict: false, value: '011', label: '"11"' });
  for (const entry of ['1e4', '0', '1000000', '+7', '']) assert.equal(compare('units', '1', entry, '2'), null);
});
test('a whitespace clear is visible and distinct from literal marker text', () => {
  assert.deepEqual(compare('team', 'A', '  ', 'B'), { conflict: true, value: '  ', label: '(empty)' });
  assert.deepEqual(compare('team', 'A', ' (empty) ', 'A'), { conflict: false, value: ' (empty) ', label: '"(empty)"' });
});
test('bad dates never round-trip through the editor as clears', () => {
  const check = value => compare('date', '2024-02-29', value, '2025-01-02');
  for (const entry of ['invalid', '2024-02', '2025-02-29', '2025-04-31', '2024-2-2', '2100-01-01'])
    assert.equal(check(entry), null);
  assert.deepEqual(check(''), { conflict: true, value: '', label: '(empty)' });
  assert.deepEqual(check('2024-02-29'), { conflict: false, value: '2025-01-02', label: '"2025-01-02"' });
});
