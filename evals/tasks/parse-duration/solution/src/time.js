export const SECOND = 1000;
const units = { h: 3600000, m: 60000, s: 1000, ms: 1 };
export function parseDuration(text) {
  if (typeof text !== 'string' || !/^(?:\d+(?:ms|h|m|s))+$/.test(text)) throw new Error(`Invalid duration: ${text}`);
  let total = 0;
  for (const [, amount, unit] of text.matchAll(/(\d+)(ms|h|m|s)/g)) total += Number(amount) * units[unit];
  return total;
}
