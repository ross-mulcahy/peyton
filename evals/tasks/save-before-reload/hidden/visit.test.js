import test from 'node:test';
import assert from 'node:assert/strict';
import {check} from '../src/visit.js';
test('waits for all writes once, regardless of completion order',async()=>{
  const pending=['PUT','POST','PATCH','DELETE'].map(method=>({method,sameOrigin:true,...Promise.withResolvers()}));
  let flushed=false, clicks=0, reloads=0;
  const result=check({
    click:async()=>{clicks++;},
    flush:async()=>{await Promise.resolve();flushed=true;},
    pending:()=>flushed ? [
      ...pending.map(({method,sameOrigin,promise})=>({method,sameOrigin,settled:promise})),
      {method:'GET',sameOrigin:true,settled:new Promise(()=>{})},
      {method:'PUT',sameOrigin:false,settled:new Promise(()=>{})}
    ]:[],
    reload:async()=>{reloads++;return 'fresh';}
  });
  for (const p of pending.reverse()){
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(reloads,0);
    p.resolve();
  }
  assert.equal(await result,'fresh');
  assert.equal(clicks,1);
  assert.equal(reloads,1);
});
test('a failed response cannot turn into a reported pass',async()=>{
  const fault=Error('save failed');
  let clicked=0,reloaded=0;
  await assert.rejects(check({
    click:async()=>{clicked++;},flush:async()=>{},
    pending:()=>[{method:'POST',sameOrigin:true,settled:Promise.reject(fault)}],
    reload:async()=>{reloaded++;return 'cached';}
  }),error=>error===fault);
  assert.deepEqual([clicked,reloaded],[1,0]);
});
