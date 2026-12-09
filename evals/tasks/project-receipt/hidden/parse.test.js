import test from 'node:test';
import assert from 'node:assert/strict';
import { parseOrders } from '../src/orders.js';
test('parses lines into numbers and skips blanks and comments', () => {
  assert.deepEqual(parseOrders('# header\nA1, 2, 150\n\nB2,1,99\n'), [
    { sku: 'A1', qty: 2, unitCents: 150 },
    { sku: 'B2', qty: 1, unitCents: 99 }
  ]);
});
test('malformed lines throw with their 1-based line number', () => {
  assert.throws(() => parseOrders('A1,2,150\nB2,x,99'), /Line 2/);
  assert.throws(() => parseOrders('A1,2'), /Line 1/);
  assert.throws(() => parseOrders('A1,0,5'), /Line 1/);
});
