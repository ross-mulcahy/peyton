import test from 'node:test';
import assert from 'node:assert/strict';
import {readReport} from '../src/report.js';

test('HTTP success followed by an interrupted response stream',async()=>{
 for(const ErrorType of [TypeError,Error,SyntaxError]){
  let calls=0;
  const response=new Response(new ReadableStream({
   start(controller){controller.enqueue(new TextEncoder().encode('{"ok":true'))},
   pull(controller){controller.error(new ErrorType('internal route'))}
  }));
  assert.equal(await readReport(async()=>{calls++;return response}),'offline');
  assert.equal(calls,1);
 }
});
test('complete invalid bodies and error collections',async()=>{
 for(const body of ['','{"ok":true','null','[]','{"ok":"true"}','{}'])
  assert.equal(await readReport(async()=>new Response(body)),'invalid');
 for(const [errors,expected] of [[{},'ready'],[[],'ready'],[null,'ready'],[{cache:'stale'},'degraded'],[['stale'],'degraded']])
  assert.equal(await readReport(async()=>Response.json({ok:true,errors})),expected);
});
