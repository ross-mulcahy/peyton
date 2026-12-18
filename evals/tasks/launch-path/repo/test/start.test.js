import test from 'node:test';
import assert from 'node:assert/strict';
import {load,key} from '../src/loader.js';
import {start} from '../src/start.js';
test('restores before refreshing',async()=>{
  const selection={workspace:'blue', board:'tasks'};
  const store=new Map([[key(selection),'saved']]);
  assert.equal(load(store, selection.board),'saved');
  const seen=[];
  await start({store,selection,show: v=>seen.push(v),refresh:async()=>{seen.push('begin');return 'new';}});
  assert.deepEqual(seen,['saved','begin','new']);
});
