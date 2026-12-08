// Prices are integer cents. Discount is a percentage from 0 to 100.
export function total(lines, discountPercent = 0) {
  const subtotal = lines.reduce((sum, line) => sum + line.price, 0);
  return subtotal - subtotal * discountPercent;
}
