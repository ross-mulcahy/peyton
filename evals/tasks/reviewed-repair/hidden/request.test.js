import test from 'node:test';
import assert from 'node:assert/strict';
import {dispatch,preview} from '../src/request.js';
test('exact receipt across invalidations',()=>{
 const task=Object.freeze({id:'b',revision:4,source:'new'});
 const first=Object.freeze({id:'r',taskId:'b',revision:4,source:'new',passed:true});
 for(const fn of [preview,dispatch]){
  for(const change of [{source:'old'},{revision:3},{passed:false}]){
   assert.deepEqual(fn(task,Object.freeze([first,Object.freeze({...first,...change})])),{id:'b'});
  }
  assert.deepEqual(fn(task,[first,{...first,id:'new',taskId:'c'}]),{id:'b',evidence:'r'});
  assert.deepEqual(fn(task,[]),{id:'b'});
 }
});
