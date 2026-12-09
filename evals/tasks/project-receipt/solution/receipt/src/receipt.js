import { formatCents } from './money.js';
import { parseOrders } from './orders.js';
import { totalsBySku, grandTotal } from './totals.js';

// One "SKU amount" line per SKU in ascending order, then "TOTAL amount".
export function renderReceipt(text) {
  const orders = parseOrders(text);
  const lines = Object.entries(totalsBySku(orders)).map(([sku, cents]) => `${sku} ${formatCents(cents)}`);
  lines.push(`TOTAL ${formatCents(grandTotal(orders))}`);
  return lines.join('\n');
}
