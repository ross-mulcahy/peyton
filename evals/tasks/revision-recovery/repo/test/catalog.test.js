import test from 'node:test';
import assert from 'node:assert/strict';
import {recover} from '../src/catalog.js';

test('adopts a new catalog', () => {
  const before = {revision:0,items:[],drafts:{},validation:{},storageError:null};
  const next = {revision:1,items:[{id:'p',label:'Print'}]};
  assert.deepEqual(recover(before,next),{...before,...next});
});
