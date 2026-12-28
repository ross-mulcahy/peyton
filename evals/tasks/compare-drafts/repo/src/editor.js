export function compare(kind, base, draft, latest) {
  const value = draft === base ? latest : draft;
  return {
    conflict: draft !== base && latest !== base && draft !== latest,
    value,
    label: value ? JSON.stringify(value) : '(empty)'
  };
}
