import test from 'node:test';
import assert from 'node:assert/strict';
import { totalsBySku, grandTotal } from '../src/totals.js';
const orders = [
  { sku: 'B2', qty: 1, unitCents: 99 },
  { sku: 'A1', qty: 2, unitCents: 150 },
  { sku: 'B2', qty: 3, unitCents: 10 }
];
test('totals per SKU in ascending SKU order', () => {
  assert.deepEqual(totalsBySku(orders), [
    { sku: 'A1', cents: 300 },
    { sku: 'B2', cents: 129 }
  ]);
});
test('digit-only SKUs sort as strings', () => {
  const totals = totalsBySku([
    { sku: '2', qty: 1, unitCents: 5 },
    { sku: '10', qty: 1, unitCents: 7 }
  ]);
  assert.deepEqual(
    totals.map(entry => entry.sku),
    ['10', '2']
  );
});
test('grand total and empty input', () => {
  assert.equal(grandTotal(orders), 429);
  assert.equal(grandTotal([]), 0);
  assert.deepEqual(totalsBySku([]), []);
});
