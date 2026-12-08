export function invoice(customer, lines) {
  let subtotal = 0;
  for (const line of lines) subtotal += line.unitCents * line.qty;
  let tax = 0;
  if (customer.country === 'GB') tax = Math.round(subtotal * 0.2);
  else if (customer.country === 'DE') tax = Math.round(subtotal * 0.19);
  else if (customer.country === 'US') tax = 0;
  else throw new Error('Unsupported country ' + customer.country);
  return { customer: customer.name, subtotal, tax, total: subtotal + tax };
}
