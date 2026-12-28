import test from 'node:test';
import assert from 'node:assert/strict';
import {dispatch,preview} from '../src/request.js';
const task={id:'a',revision:3,source:'receipt'};
test('repair cost includes current evidence',()=>{
 const reports=[{id:'one',taskId:'a',revision:3,source:'receipt',passed:true}];
 assert.deepEqual(preview(task,reports),dispatch(task,reports));
 assert.deepEqual(dispatch(task,reports),{id:'a',evidence:'one'});
});
