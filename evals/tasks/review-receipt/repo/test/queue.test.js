import test from 'node:test';
import assert from 'node:assert/strict';
import {next} from '../src/queue.js';
const key = {revision:1,edit:'first',tree:'abc'};
test('unchanged answer still needs a review', () => {
  const job = {...key,checks:{...key,passed:true},review:{...key,verdict:'changes_requested'},reply:{attempts:1,before:'abc',after:'abc',edits:[]}};
  assert.deepEqual(next(job), {action:'review',edit:'first'});
  assert.deepEqual(next({}), {action:'hold'});
});
