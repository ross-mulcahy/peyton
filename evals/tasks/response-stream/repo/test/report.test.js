import test from 'node:test';
import assert from 'node:assert/strict';
import {readReport} from '../src/report.js';

test('normal reports and lost connection',async()=>{
 assert.equal(await readReport(async()=>Response.json({ok:true})),'ready');
 assert.equal(await readReport(async()=>Response.json({ok:false})),'degraded');
 assert.equal(await readReport(async()=>{throw Error('offline')}),'offline');
});
