export function preserves(previous, proposed) {
  return proposed.length <= 40 && previous.every(name => proposed.includes(name));
}
