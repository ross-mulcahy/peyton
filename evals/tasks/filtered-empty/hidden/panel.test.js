import test from 'node:test';
import assert from 'node:assert/strict';
import {panel} from '../src/panel.js';

test('hide the last visible book with the editor open',()=>{
  const hidden=Object.freeze([{id:'A',hidden:true},{id:'B',hidden:true}]);
  for(const draft of ['','Text']){
    assert.deepEqual(panel([...hidden,{id:'C'}],draft),{visible:['C'],draft,notice:null});
    assert.deepEqual(panel(hidden,draft),{visible:[],draft,notice:'Show hidden books'});
    assert.deepEqual(panel(hidden,draft,true),{visible:['A','B'],draft,notice:null});
    assert.equal(panel([],draft).notice,null);
  }
});
