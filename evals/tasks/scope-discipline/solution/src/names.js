export function initials(fullName) {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '';
  const chosen = parts.length === 1 ? parts : [parts[0], parts.at(-1)];
  return chosen.map(part => part[0]).join('').toUpperCase();
}
