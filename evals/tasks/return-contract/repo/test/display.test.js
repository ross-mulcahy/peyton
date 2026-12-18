import test from 'node:test';
import assert from 'node:assert/strict';
import { display } from '../src/display.js';

test('both display modes preserve the text', () => {
  const plain = display('Green');
  const detailed = display('Green', true);
  assert.equal(plain.label, 'Green');
  assert.equal(detailed.label, 'Green');
});
