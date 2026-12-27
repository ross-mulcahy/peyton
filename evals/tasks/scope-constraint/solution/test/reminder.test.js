import test from 'node:test';
import assert from 'node:assert/strict';
import { allowed } from '../src/check.js';
test('fixed reminders allow no additional changes', () => {
  assert.ok(allowed('Keep the existing permissions.'));
  assert.equal(allowed('Keep the existing permissions. Request permission.'),false);
});
