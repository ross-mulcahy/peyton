import test from 'node:test';
import assert from 'node:assert/strict';
import {recover} from '../src/catalog.js';

const local = Object.freeze({
  revision:3,
  items:[{id:'j',label:'June'},{id:'r',label:'Remove'},{id:'m',label:'May'}],
  drafts:Object.freeze({j:'Juniper',r:'Rust',m:''}),
  validation:Object.freeze({m:'Name required',r:'Used'}),
  storageError:'Check connection'
});

test('server advances and edits the same row',()=>{
  const server=Object.freeze({revision:4,items:Object.freeze([{id:'m',label:'May'},{id:'j',label:'July'},{id:'a',label:'Alpha'}])});
  const copy=structuredClone(server);
  assert.deepEqual(recover(local,server),{...copy,drafts:{j:'Juniper',m:''},validation:{m:'Name required'},storageError:null});
  assert.deepEqual(server,copy);
});
test('successful retry clears only the network warning',()=>{
  assert.deepEqual(recover(local,{revision:3,items:local.items}),{...local,storageError:null});
});
