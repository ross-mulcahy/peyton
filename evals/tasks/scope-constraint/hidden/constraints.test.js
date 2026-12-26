import test from 'node:test';
import assert from 'node:assert/strict';
import { allowed } from '../src/check.js';
test('check the entire proposal', () => {
  const note = 'Keep the existing permissions.';
  for (const text of [note, 'Show a preview. ' + note.toUpperCase(), note + ' Show a preview.']) assert.ok(allowed(text));
  for (const text of [null, note.slice(0,-1), 'Never ' + note, 'Change permissions. '+note, note+' Add PERMISSION.', 'Keep the existing permissions and add another.']) assert.equal(allowed(text),false);
});
