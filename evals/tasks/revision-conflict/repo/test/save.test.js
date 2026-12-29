import test from 'node:test';
import assert from 'node:assert/strict';
import {save} from '../src/save.js';
test('an accepted edit uses the confirmed revision',async()=>{
  const state = Object.freeze({revision:2,draft:'Review',saved:'Plan',conflict:false});
  assert.deepEqual(await save(state,async()=>({status:200,revision:3}),assert.fail),
    {...state,revision:3,saved:'Review'});
});
