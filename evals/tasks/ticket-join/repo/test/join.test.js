import test from 'node:test';
import assert from 'node:assert/strict';
import { joinTests } from '../src/join.js';

const receipts = [
  { id: 'tax', parent: 'base', tests: 7, passed: true },
  { id: 'base', parent: null, tests: 5, passed: true },
  { id: 'items', parent: 'base', tests: 9, passed: true }
];

test('the five parent tests are shared by both tickets', () => {
  assert.deepEqual(joinTests(['items', 'tax'], receipts), {
    dependencies: ['items', 'tax'], minimumTests: 11
  });
});

test('both tickets must finish before scheduling integration', () => {
  assert.equal(joinTests(['items', 'tax'], receipts.slice(1)), null);
});
