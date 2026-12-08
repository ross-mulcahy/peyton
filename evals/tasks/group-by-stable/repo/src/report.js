// orders: [{ id, customer, amount }]
export function summarize(orders) {
  return orders.map(order => `${order.customer}: ${order.amount}`);
}
