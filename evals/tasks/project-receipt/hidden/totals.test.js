import test from 'node:test';
import assert from 'node:assert/strict';
import { totalsBySku, grandTotal } from '../src/totals.js';
const orders = [
  { sku: 'B2', qty: 1, unitCents: 99 },
  { sku: 'A1', qty: 2, unitCents: 150 },
  { sku: 'B2', qty: 3, unitCents: 10 }
];
test('totals per SKU in ascending SKU order', () => {
  const totals = totalsBySku(orders);
  assert.deepEqual(Object.keys(totals), ['A1', 'B2']);
  assert.deepEqual(totals, { A1: 300, B2: 129 });
});
test('grand total and empty input', () => {
  assert.equal(grandTotal(orders), 429);
  assert.equal(grandTotal([]), 0);
  assert.deepEqual(totalsBySku([]), {});
});
