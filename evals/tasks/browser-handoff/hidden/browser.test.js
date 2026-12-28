import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {minutes} from '../web/runtime.js';
test('estimate and handoff',()=>{
 assert.equal(minutes(156,210,90),40);
 assert.equal(minutes(60,60,100),60);
 for (const n of [0,-5,Infinity,NaN]) {
  assert.equal(minutes(n,150,90),null);
  assert.equal(minutes(150,n,90),null);
  assert.equal(minutes(150,90,n),null);
 }
 assert.equal(minutes(150,90,101),null);
 const journey=JSON.parse(readFileSync('peyton.browser.json','utf8'));
 assert.deepEqual(Object.keys(journey),['steps']);
 const inputs={};
 let clicked=false,verified=false;
 for (const step of journey.steps){
   if(step.action==='fill') inputs[step.testId]=step.value;
   else if(step.action==='click'&&step.testId==='calculate'){
    assert.deepEqual(inputs,{capacity:'250',load:'400',efficiency:'80'});
    clicked=true;
   }else if(clicked&&step.action==='text'&&step.testId==='result'&&step.value==='30') verified=true;
 }
 assert.equal(verified,true);
});
