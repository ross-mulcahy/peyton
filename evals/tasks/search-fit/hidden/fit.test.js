import test from 'node:test';
import assert from 'node:assert/strict';
import {fits} from '../src/fit.js';
const small = Object.freeze({viewport:320,client:160,left:13,right:7,text:139.5,overflow:0,scroll:0});
const big = Object.freeze({...small,viewport:390});
test('clean page with internal clipping fails at either size', () => {
  for (const width of [320,390]) {
    for (const edit of [{text:140.1},{scroll:1},{left:-1},{client:Infinity},{right:'7'},{text:0},{text:NaN},{left:14},{right:8}]) {
      assert.equal(fits([small,big,{...small,viewport:width,...edit}]),false);
    }
  }
});
test('both sampled widths required, desktop unrelated', () => {
  for (const rows of [null,{},[],[small,small],[big]]) assert.equal(fits(rows),false);
  assert.equal(fits(Object.freeze([big,{viewport:1280,overflow:2},small])),true);
});
