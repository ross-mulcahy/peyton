import test from 'node:test';
import assert from 'node:assert/strict';
import {combine} from '../src/check.js';
test('independent actions and hard limits',()=>{
 const orig=Object.freeze(['click','text','text']);
 const more=Object.freeze(['text','click','text']);
 assert.deepEqual(combine(orig,more),[...orig,'reload',...more]);
 assert.notEqual(combine(orig),orig);
 for(const bad of [false,null,{},[],['text','click'],['click',1,'text']]){
  assert.equal(combine(bad,more),null);
  assert.equal(combine(orig,bad),null);
 }
 const n=k=>[...Array(k-2).fill('show'),'click','text'];
 assert.equal(combine(n(83),n(12)).length,96);
 assert.equal(combine(n(84),n(12)),null);
 assert.equal(combine(n(83),n(13)),null);
 assert.equal(combine(orig,n(13)),null);
});
