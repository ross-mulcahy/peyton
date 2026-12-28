import test from 'node:test';
import assert from 'node:assert/strict';
import {preserves} from '../src/sequence.js';

test('retain checks',()=>{
  assert.equal(preserves(['load','ready'],['load','wait','ready']),true);
  assert.equal(preserves(['load','ready'],['load','wait']),false);
});
