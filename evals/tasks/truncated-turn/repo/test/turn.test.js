import test from 'node:test';
import assert from 'node:assert/strict';
import {next} from '../src/turn.js';
test('apply a complete batch only',()=>{
  const state={remaining:6,retried:false};
  const reply={tokens:4,operations:['save'],reason:'complete'};
  assert.deepEqual(next(state,reply),{action:'apply',operations:['save'],remaining:2});
  assert.deepEqual(next(state,{...reply,reason:'cut'}),{action:'retry',remaining:2});
});
