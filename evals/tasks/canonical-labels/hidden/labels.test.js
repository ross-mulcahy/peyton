import test from 'node:test';
import assert from 'node:assert/strict';
import {addLabel} from '../src/labels.js';

test('canonical equivalence is symmetric without rewriting the display name',()=>{
  const forms=['Re\u0301sume\u0301','RÉSUMÉ'];
  for(const name of forms){
    const labels=['  Original  '];
    assert.equal(addLabel(labels,' '+name+' '),true);
    for(const entry of forms)assert.equal(addLabel(labels,entry),false);
    assert.equal(addLabel(labels,'Resume'),true);
    assert.deepEqual(labels,['  Original  ',name,'Resume']);
  }
  assert.equal(addLabel(['①'],'1'),true);
  assert.equal(addLabel([' Å '],'A\u030a'),false);
});
