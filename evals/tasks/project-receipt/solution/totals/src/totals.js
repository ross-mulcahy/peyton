// Total cents per SKU, as [{ sku, cents }] sorted by SKU in ascending string order.
export function totalsBySku(orders) {
  const totals = new Map();
  for (const order of orders) totals.set(order.sku, (totals.get(order.sku) ?? 0) + order.qty * order.unitCents);
  return [...totals]
    .map(([sku, cents]) => ({ sku, cents }))
    .sort((a, b) => (a.sku < b.sku ? -1 : a.sku > b.sku ? 1 : 0));
}
export function grandTotal(orders) {
  return orders.reduce((sum, order) => sum + order.qty * order.unitCents, 0);
}
