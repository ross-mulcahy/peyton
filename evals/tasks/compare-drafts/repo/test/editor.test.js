import test from 'node:test';
import assert from 'node:assert/strict';
import { compare } from '../src/editor.js';

test('changes to the same assignment need a choice', () => {
  assert.deepEqual(compare('team', 'A', 'B', 'C'), { conflict: true, value: 'B', label: '"B"' });
});
