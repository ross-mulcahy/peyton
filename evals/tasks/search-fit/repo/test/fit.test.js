import test from 'node:test';
import assert from 'node:assert/strict';
import {fits} from '../src/fit.js';
const field = {viewport:320,client:160,left:12,right:8,text:140,overflow:0,scroll:0};
test('exact fit at both sizes', () => {
  assert.equal(fits([field,{...field,viewport:390}]),true);
  assert.equal(fits([field,{...field,viewport:390,overflow:1}]),false);
});
