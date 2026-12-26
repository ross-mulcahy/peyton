import test from 'node:test';
import assert from 'node:assert/strict';
import {createEditor} from '../src/editor.js';

test('successful write receives the current label', async () => {
  const editor = createEditor();
  assert.equal(editor.open('North'), true);
  assert.equal(await editor.submit(label => assert.equal(label,'North')), true);
  assert.deepEqual(editor.read(), {label:'North', error:'', busy:false});
});
