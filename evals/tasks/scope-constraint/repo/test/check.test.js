import test from 'node:test';
import assert from 'node:assert/strict';
import { allowed } from '../src/check.js';
test('rejects permission changes', () => {
  assert.equal(allowed('Add a shortcut.'), true);
  assert.equal(allowed('Change permissions.'), false);
  assert.equal(allowed('Request permission.'), false);
});
