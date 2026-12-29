import test from 'node:test';
import assert from 'node:assert/strict';
import {route} from '../src/route.js';
test('the verified result goes to independent review',()=>{
 assert.deepEqual(route('v1',{version:'v1',passed:true,screens:[{name:'desktop',passed:true,step:2},{name:'mobile',passed:true,step:4}]}),{state:'review',steps:[2,4]});
});
