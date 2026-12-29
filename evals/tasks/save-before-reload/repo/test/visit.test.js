import test from 'node:test';
import assert from 'node:assert/strict';
import {check} from '../src/visit.js';
test('the browser reports the save before reloading',async()=>{
  const events=[];
  const page={
    click:async()=>events.push('click'),
    flush:async()=>events.push('flush'),
    pending:()=>[{method:'PUT',sameOrigin:true,settled:Promise.resolve()}],
    reload:async()=>{events.push('reload');return 'saved';}
  };
  assert.equal(await check(page),'saved');
  assert.deepEqual(events,['click','flush','reload']);
});
