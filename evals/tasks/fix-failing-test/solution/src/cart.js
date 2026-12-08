// Prices are integer cents. Discount is a percentage from 0 to 100.
export function total(lines, discountPercent = 0) {
  const subtotal = lines.reduce((sum, line) => sum + line.price * line.quantity, 0);
  return Math.round(subtotal * (100 - discountPercent) / 100);
}
