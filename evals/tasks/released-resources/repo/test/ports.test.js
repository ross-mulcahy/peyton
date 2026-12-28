import test from 'node:test';
import assert from 'node:assert/strict';
import {validTimeline} from '../src/ports.js';
test('overlap and boundary', () => {
  const a = {port:'A',start:2,end:6};
  assert.equal(validTimeline([a,{port:'A',start:5,end:9}]),false);
  assert.equal(validTimeline([a,{port:'A',start:6,end:9}]),true);
});
