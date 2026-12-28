import test from 'node:test';
import assert from 'node:assert/strict';
import {collect} from '../src/pages.js';
test('opaque cursors and priority order',async()=>{
 const pages=[{items:[{id:'z'}],next:'zz'},{items:[],next:'a?'},{items:[{id:'a'},{id:'3'}],next:null}];
 const calls=[];
 const rows=await collect(async cursor=>{calls.push(cursor);return pages.shift()});
 assert.deepEqual(calls,[null,'zz','a?']);
 assert.deepEqual(rows,[{id:'z'},{id:'a'},{id:'3'}]);
});
test('cycles, duplicates and malformed pages stop before a fourth read',async()=>{
 for(const page of [null,{items:[{id:'z'}],next:null},{items:[],next:'A'},{items:[],next:''},{items:[]},{items:[null],next:null}]){
  const pages=[{items:[{id:'z'}],next:'A'},{items:[],next:'B'},page];
  let calls=0;
  await assert.rejects(collect(async()=>{calls++;return pages.shift()}),/^Error: Invalid page$/);
  assert.equal(calls,3);
 }
});
