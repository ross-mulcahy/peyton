// Parses "sku,qty,unitCents" lines. Blank lines and lines starting with # are skipped.
export function parseOrders(text) {
  const orders = [];
  for (const [index, raw] of String(text).split('\n').entries()) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(',').map(part => part.trim());
    const [sku, qty, unitCents] = parts;
    if (parts.length !== 3 || !sku || !/^\d+$/.test(qty) || !/^\d+$/.test(unitCents) || Number(qty) === 0)
      throw new Error(`Line ${index + 1}: expected sku,qty,unitCents`);
    orders.push({ sku, qty: Number(qty), unitCents: Number(unitCents) });
  }
  return orders;
}
