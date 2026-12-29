import test from 'node:test';
import assert from 'node:assert/strict';
import {actions} from '../src/plan.js';
test('author only with both conditions',()=>{
 for(const privateApp of [true,false,'true',undefined]){
   for(const journey of [undefined,3,null,'',false,{},'abc123','generate']){
     const ordered=['build','test'];
     if(typeof journey==='string' && journey.length)ordered.push('verify');
     if(journey==='generate' && privateApp===true)ordered.splice(1,0,'author');
     assert.deepEqual(actions({privateApp,journey}),ordered);
   }
 }
});
