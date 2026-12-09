// Total cents per SKU, as an object whose keys are in ascending SKU order.
export function totalsBySku(orders) {
  const totals = {};
  for (const order of orders) totals[order.sku] = (totals[order.sku] ?? 0) + order.qty * order.unitCents;
  return Object.fromEntries(
    Object.keys(totals)
      .sort()
      .map(sku => [sku, totals[sku]])
  );
}
export function grandTotal(orders) {
  return orders.reduce((sum, order) => sum + order.qty * order.unitCents, 0);
}
