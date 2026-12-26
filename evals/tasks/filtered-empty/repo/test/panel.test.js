import test from 'node:test';
import assert from 'node:assert/strict';
import {panel} from '../src/panel.js';
test('first book',()=>{
  assert.equal(panel([],null).notice,'Add a book');
  assert.equal(panel([],'Title').notice,null);
  assert.deepEqual(panel([{id:'A'}],null),{visible:['A'],draft:null,notice:null});
});
