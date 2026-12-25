import test from 'node:test';
import assert from 'node:assert/strict';
import {createPicker} from '../src/picker.js';
test('valid search and selection', () => {
  const picker = createPicker();
  assert.equal(picker.update(['draft','print']), 'draft');
  assert.equal(picker.select('print'), 'print');
  assert.equal(picker.update(null), null);
  assert.equal(picker.value(), null);
});
