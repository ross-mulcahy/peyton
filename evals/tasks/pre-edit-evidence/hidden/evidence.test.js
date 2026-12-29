import test from 'node:test';
import assert from 'node:assert/strict';
import {canPublish} from '../src/evidence.js';
test('publish only verified work',()=>{
 for(const sequence of ['pass','pass fail source pass','pass source pass test','source pass source pass','pass source fail','pass source pass fail','test pass test pass'])assert.equal(canPublish(Object.freeze(sequence.split(' '))),false);
 for(const sequence of ['test pass source test source pass note','fail pass source pass','pass source fail pass'])assert.equal(canPublish(Object.freeze(sequence.split(' '))),true);
});
