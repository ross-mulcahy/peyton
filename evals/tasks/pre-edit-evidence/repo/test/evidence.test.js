import test from 'node:test';
import assert from 'node:assert/strict';
import {canPublish} from '../src/evidence.js';
test('the first check precedes implementation',()=>{
 assert.equal(canPublish(['test','pass','source','pass']),true);
 assert.equal(canPublish(['source','pass']),false);
});
