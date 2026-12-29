import test from 'node:test';
import assert from 'node:assert/strict';
import {verified} from '../src/verified.js';
test('matching results',()=>{
 const rows=['desktop','mobile'].map(screen=>({screen,before:'',after:'12 days',visible:true}));
 assert.equal(verified('12 days',rows),true);
});
