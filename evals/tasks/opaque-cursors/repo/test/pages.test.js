import test from 'node:test';
import assert from 'node:assert/strict';
import {collect} from '../src/pages.js';
test('one page',async()=>{
 const items=[{id:'one'}];
 assert.deepEqual(await collect(async cursor=>{
   assert.equal(cursor,null);
   return {items,next:null};
 }),items);
});
