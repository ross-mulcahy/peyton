import test from 'node:test';
import assert from 'node:assert/strict';
import { display } from '../src/display.js';
test('the public contract is stable', () => {
  for (const value of ['Blue', '']) {
    assert.equal(display(value), value);
    assert.deepEqual(display(value, true), { label: value });
  }
});
