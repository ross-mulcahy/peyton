import test from 'node:test';
import assert from 'node:assert/strict';
import { inventory } from '../src/inventory.js';

test('a stale caller cannot overwrite a concurrent stocktake', { timeout: 2000 }, async () => {
  let row = { revision: 0, count: 8 };
  const store = {
    read: async () => ({ ...row }),
    write: async next => { row = next; }
  };
  const first = inventory(store);
  const second = inventory(store);
  assert.deepEqual(await Promise.all([first.save(0, 5), second.save(0, 7)]), [true, false]);
  assert.deepEqual(row, { revision: 1, count: 5 });
});
