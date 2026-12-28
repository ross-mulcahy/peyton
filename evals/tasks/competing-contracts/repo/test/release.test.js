import test from 'node:test';
import assert from 'node:assert/strict';
import {publish} from '../src/drawing.js';
test('public releases round trip', () => {
  const rows = [{title:'A',release:0},{title:'A',release:2}];
  assert.deepEqual(JSON.parse(publish(rows)),rows);
});
