export function reapply(base, draft, latest) {
  const data = { ...latest.data };
  for (const [key, value] of Object.entries(draft)) {
    if (value === base.data[key]) continue;
    if (data[key] !== base.data[key] && data[key] !== value) return null;
    data[key] = value;
  }
  return { revision: latest.revision, data };
}
