import test from 'node:test';
import assert from 'node:assert/strict';
import {next} from '../src/turn.js';
test('only one recovery with a confirmed receipt and available funds',()=>{
 const run=(tokens,retried=false,reason='cut')=>next(Object.freeze({remaining:8,retried}),Object.freeze({tokens,reason,operations:['unsafe']}));
 for(const tokens of [null,undefined,0,-1,'1',9,1.2,Infinity]) assert.deepEqual(run(tokens,false,'complete'),{action:'hold',remaining:0});
 assert.deepEqual(run(8),{action:'hold',remaining:0});
 assert.deepEqual(run(2,true),{action:'hold',remaining:6});
 assert.deepEqual(run(3,false,'stop'),{action:'hold',remaining:5});
 assert.deepEqual(run(4),{action:'retry',remaining:4});
 assert.deepEqual(run(8,true,'complete'),{action:'apply',operations:['unsafe'],remaining:0});
});
