import test from 'node:test';
import assert from 'node:assert/strict';
import {receipt} from '../src/receipt.js';
test('matching report',()=>{
 const entry={command:'node --test',exitCode:0};
 assert.deepEqual(receipt({tree:'v',reported:[entry],recorded:[entry]},{tree:'v',passed:true}),entry);
});
