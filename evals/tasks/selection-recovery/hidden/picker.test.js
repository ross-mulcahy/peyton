import test from 'node:test';
import assert from 'node:assert/strict';
import {createPicker} from '../src/picker.js';
test('restore only across invalid searches, even with multiple controls', () => {
  const names = Object.freeze(['draft','mono','press']);
  const a = createPicker(), b = createPicker();
  a.update(names);
  a.select('press');
  b.update(names);
  for (let i=0;i<3;i++) {
    assert.equal(a.update(null),null);
    assert.equal(a.select('draft'),null);
    assert.equal(a.value(),null);
  }
  assert.equal(b.value(),'draft');
  assert.equal(a.update(names),'press');
  assert.equal(a.value(),'press');
  assert.equal(a.update(['mono']),'mono');
  assert.equal(a.update(names),'mono');
  assert.equal(a.update([]),null);
  assert.equal(a.update(names),'draft');
});
