export function stats(numbers) {
  const count = numbers.length, sum = numbers.reduce((a, b) => a + b, 0);
  return { count, sum, mean: count ? sum / count : 0 };
}
