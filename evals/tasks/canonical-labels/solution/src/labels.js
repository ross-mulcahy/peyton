const key = value => value.trim().normalize("NFC").toLowerCase();
export function addLabel(labels, text) {
  const name = key(text);
  if (!name || labels.some(label => key(label) === name)) return false;
  labels.push(text.trim());
  return true;
}
