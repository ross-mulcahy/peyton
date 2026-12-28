export function fits(samples) {
  if (!Array.isArray(samples)) return false;
  return [320,390].every(width => {
    const rows = samples.filter(s => s?.viewport === width);
    return rows.length > 0 && rows.every(s =>
      [s.client,s.left,s.right,s.text].every(n => Number.isFinite(n) && n >= 0)
      && s.text > 0 && s.client > 0 && s.scroll === 0 && s.overflow === 0
      && s.text <= s.client - s.left - s.right);
  });
}
