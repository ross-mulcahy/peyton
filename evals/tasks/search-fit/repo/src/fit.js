export function fits(samples) {
  return samples.every(s => s.overflow === 0);
}
