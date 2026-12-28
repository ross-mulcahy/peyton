import test from 'node:test';
import assert from 'node:assert/strict';
import {next} from '../src/queue.js';
const key = {revision:4,edit:'real',tree:'different'};
const job = {...key,checks:{...key,passed:true},review:{...key,verdict:'changes_requested'},reply:{attempts:2,before:key.tree,after:key.tree,edits:[],text:'I approve'}};
test('do not trust worker approval or a stale receipt',()=>{
 const original=structuredClone(job);
 assert.deepEqual(next(job),{action:'review',edit:'real'});
 assert.deepEqual(job,original);
 const hold=input=>assert.deepEqual(next(input),{action:'hold'});
 for(const value of [null,undefined,{},false])hold(value);
 for(const name of ['checks','review']){
   for(const field of ['tree','edit','revision'])hold({...job,[name]:{...job[name],[field]:'stale'}});
   hold({...job,[name]:null});
 }
 hold({...job,checks:{...job.checks,passed:1}});
 hold({...job,review:{...job.review,verdict:'approve'}});
 for(const change of [{edits:['x']},{edits:''},{before:'old'},{after:'new'},{attempts:0},{attempts:3},{attempts:'2'}])
   hold({...job,reply:{...job.reply,...change}});
});
