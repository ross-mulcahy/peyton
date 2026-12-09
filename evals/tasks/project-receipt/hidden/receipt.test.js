import test from 'node:test';
import assert from 'node:assert/strict';
import { renderReceipt } from '../src/receipt.js';
test('renders a receipt from order text', () => {
  assert.equal(renderReceipt('B2,1,99\n# note\nA1,2,150\nB2,3,10'), 'A1 $3.00\nB2 $1.29\nTOTAL $4.29');
});
test('an empty order list renders only the total', () => {
  assert.equal(renderReceipt('\n# nothing\n'), 'TOTAL $0.00');
});
test('a malformed line is reported, not hidden', () => {
  assert.throws(() => renderReceipt('A1,2,150\nbad'), /Line 2/);
});
test('digit-only SKUs keep string order on the receipt', () => {
  assert.equal(renderReceipt('2,1,5\n10,1,7'), '10 $0.07\n2 $0.05\nTOTAL $0.12');
});
