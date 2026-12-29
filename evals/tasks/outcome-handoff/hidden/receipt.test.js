import test from 'node:test';
import assert from 'node:assert/strict';
import {route} from '../src/route.js';
test('separate a current two-screen receipt from prose and stale reports',()=>{
 const mobile={name:'mobile',step:7,passed:true,contents:'private'};
 const desktop={name:'desktop',step:3,passed:true};
 const receipt={version:'v2',passed:true,screens:[mobile,desktop]};
 assert.deepEqual(route('v2',receipt),{state:'review',steps:[3,7]});
 for(const input of [null,{}, {...receipt,version:'v1'},{...receipt,passed:false},...[[mobile],[desktop,desktop],[mobile,{...desktop,step:0}],[desktop,{...mobile,passed:false}],[mobile,{...desktop,step:1.5}]].map(screens=>({...receipt,screens}))])
 assert.deepEqual(route('v2',input),{state:'hold'});
});
