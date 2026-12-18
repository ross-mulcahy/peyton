import test from 'node:test';
import assert from 'node:assert/strict';
import {catalogue} from '../src/export.js';
test('preserves order and values without mutating input', () => {
  const rows = [{id:0,title:'',available:false},{id:4,title:'B',available:true}];
  const input = rows.map(r => Object.freeze({...r, extras: {id: 20}}));
  assert.deepEqual(JSON.parse(catalogue(input)),rows);
  assert.deepEqual(JSON.parse(catalogue([])),[]);
});
