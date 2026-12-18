import test from 'node:test';
import assert from 'node:assert/strict';
import {key} from '../src/loader.js';
import {start} from '../src/start.js';
test('startup uses both keys and preserves existing content on failure',async()=>{
  const selection={workspace:'red',board:'tasks'};
  const store=new Map([[key(selection),'current'],[key({...selection,workspace:'blue'}),'other']]);
  const seen=[];
  await start({store,selection,show:v=>seen.push(v),refresh:async()=>{seen.push('begin');throw Error('offline');}}).catch(()=>{});
  assert.deepEqual(seen,['current','begin']);
});
