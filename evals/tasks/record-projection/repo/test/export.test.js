import test from 'node:test';
import assert from 'node:assert/strict';
import {catalogue} from '../src/export.js';
test('only public columns reach the export', () => {
  const product = { id: 8, title: 'Board', available: true };
  const rendered = catalogue([{...product, note:'internal', cost:17}]);
  assert.ok(!rendered.includes('internal'));
  assert.deepEqual(JSON.parse(rendered), [product]);
});
