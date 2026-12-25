import test from 'node:test';
import assert from 'node:assert/strict';
import {validTimeline} from '../src/ports.js';
const a=Object.freeze({port:'A',created:0,start:4,end:20,released:11});
const b=Object.freeze({port:'A',start:10,end:15});
test('release preserves past occupancy while allowing later reuse',()=>{
  assert.equal(validTimeline(Object.freeze([b,a])),false);
  assert.equal(validTimeline([a,{...b,released:12}]),false);
  assert.equal(validTimeline([{...b,start:11},a]),true);
  assert.equal(validTimeline([a,{...b,port:'B'}]),true);
  for(const released of [0,4]) assert.equal(validTimeline([{...a,released},{...b,start:4}]),true);
});
test('even released records must be well formed',()=>{
  assert.equal(validTimeline([]),true);
  for(const rows of [null,{},[null], [0], ...[{start:-1},{start:20},{end:Infinity},{released:21},{released:2.5},{released:false},{port:''}].map(change=>[{...a,...change}])])
    assert.equal(validTimeline(rows),false);
});

test('advance reservations conflict even when cancelled before the port is used',()=>{
  const first={port:'P',created:1,start:40,end:80};
  const removed={...first,created:3,released:8};
  assert.equal(validTimeline([removed,first]),false);
  assert.equal(validTimeline([removed,{...first,created:8}]),true);
  assert.equal(validTimeline([removed,{...first,created:9}]),true);
  assert.equal(validTimeline([removed,{...first,start:80,end:100}]),true);
  assert.equal(validTimeline([removed,{...first,created:41}]),false);
  assert.equal(validTimeline([{...removed,created:9}]),false);
});
