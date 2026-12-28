import test from 'node:test';
import assert from 'node:assert/strict';
import {addLabel} from '../src/labels.js';
test('trims entered labels and checks case',()=>{
  const names=[];
  assert.equal(addLabel(names,'  Rare '),true);
  assert.equal(addLabel(names,'rare'),false);
  assert.equal(addLabel(names,'  '),false);
  assert.deepEqual(names,['Rare']);
});
