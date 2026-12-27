import test from 'node:test';
import assert from 'node:assert/strict';
import {preserves} from '../src/sequence.js';

test('keep both occurrences around a restart as the list grows',()=>{
  const half=Array.from({length:18},(_,i)=>'check-'+i);
  const old=Object.freeze([...half,'visible','restart','visible',...half,'end']);
  const extra=['type','wait','reset','results'];
  const next=Object.freeze([...old.slice(0,20),...extra,...old.slice(20)]);
  assert.equal(preserves(old,next),true);
  assert.equal(preserves(old,next.filter((_,index)=>index!==18)),false);
  assert.equal(preserves(old,[...next.slice(0,18),'restart','visible',...next.slice(20)]),false);
  assert.equal(preserves(old,[...next,...Array(52).fill('wait')]),true);
  assert.equal(preserves(old,[...next,...Array(53).fill('wait')]),false);
  assert.equal(preserves([],[]),true);
});
