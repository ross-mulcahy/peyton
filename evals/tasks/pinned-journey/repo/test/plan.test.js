import test from 'node:test';
import assert from 'node:assert/strict';
import {actions} from '../src/plan.js';
test('adopt an existing browser journey',()=>{
 assert.deepEqual(actions({journey:'abc'}),['build','test','verify']);
});
