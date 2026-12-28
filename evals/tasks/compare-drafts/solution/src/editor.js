export function compare(kind, base, draft, latest) {
  function normalize(value) {
    if (kind === 'team') return value.trim();
    if (kind === 'units') {
      const digits = value.trim();
      return /^\d+$/.test(digits) && Number(digits) > 0 && Number(digits) <= 999999 ? String(Number(digits)) : null;
    }
    if (!value) return '';
    const time = Date.parse(value);
    return /^20\d\d-\d\d-\d\d$/.test(value) &&
      Number.isFinite(time) &&
      new Date(time).toISOString().slice(0, 10) === value
      ? value
      : null;
  }
  const input = normalize(draft);
  if (input === null) return null;
  const before = normalize(base);
  const current = normalize(latest);
  const changed = input !== before;
  const display = changed ? input : current;
  return {
    conflict: changed && current !== before && current !== input,
    value: changed ? draft : latest,
    label: display ? JSON.stringify(display) : '(empty)'
  };
}
