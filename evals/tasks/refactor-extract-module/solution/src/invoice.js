import { taxFor } from './tax.js';
export function invoice(customer, lines) {
  const subtotal = lines.reduce((sum, line) => sum + line.unitCents * line.qty, 0);
  const tax = taxFor(customer.country, subtotal);
  return { customer: customer.name, subtotal, tax, total: subtotal + tax };
}
