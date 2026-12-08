const rates = { GB: 0.2, DE: 0.19, US: 0 };
export function taxFor(country, subtotal) {
  if (!(country in rates)) throw new Error('Unsupported country ' + country);
  return Math.round(subtotal * rates[country]);
}
