import test from 'node:test';
import assert from 'node:assert/strict';
import {save} from '../src/save.js';
test('two conflicts and one explicit save preserve the draft',async()=>{
  const writes=[],reads=[];
  const write=async body=>{
    writes.push(body);
    if(writes.length>3)throw Error('extra write');
    return writes.length===3?{status:200,revision:7}:{status:409};
  };
  const read=async()=>{reads.push(writes.length);return {revision:2+reads.length*2,note:'Other '+reads.length}};
  let state={revision:2,draft:'First',saved:'Plan',conflict:false};
  for(const [index,draft] of ['First','Second','Together'].entries()){
    const before=Object.freeze({...state,draft});
    state=await save(before,write,read);
    assert.deepEqual(writes.at(-1),{revision:before.revision,note:draft});
    assert.equal(writes.length,index+1);
    assert.deepEqual(state,{revision:[4,6,7][index],draft,saved:['Other 1','Other 2','Together'][index],conflict:index<2});
  }
  assert.deepEqual(reads,[1,2]);
});
test('failed saves and stale or missing reads never claim success',async()=>{
  const state=Object.freeze({revision:4,draft:'Keep',saved:'Plan',conflict:false});
  for(const revision of [4,2,5.1,undefined])await assert.rejects(save(state,async()=>({status:409}),async()=>({revision,note:'Stale'})));
  for(const status of [403,500,503])await assert.rejects(save(state,async()=>({status}),async()=>({revision:6,note:'Other'})));
  await assert.rejects(save(state,async()=>({status:409}),async()=>{throw Error('offline')}),/offline/);
});
