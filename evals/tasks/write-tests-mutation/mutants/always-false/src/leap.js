export function isLeapYear(year) {
  if (!Number.isInteger(year)) throw new TypeError('year must be an integer');
  return false;
}
