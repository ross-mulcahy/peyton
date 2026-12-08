// orders: [{ id, customer, amount }]
export function summarize(orders) {
  return orders.map(order => `${order.customer}: ${order.amount}`);
}
export function totalsByCustomer(orders) {
  const totals = new Map();
  for (const order of orders) totals.set(order.customer, (totals.get(order.customer) ?? 0) + order.amount);
  return [...totals].map(([customer, total]) => ({ customer, total })).sort((a, b) => b.total - a.total);
}
