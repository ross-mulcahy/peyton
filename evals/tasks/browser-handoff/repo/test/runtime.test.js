import test from 'node:test';
import assert from 'node:assert/strict';
import {minutes} from '../web/runtime.js';
test('runtime accounts for losses',()=>{
 assert.equal(minutes(250,400,80),30);
 assert.equal(minutes(250,0,80),null);
});
