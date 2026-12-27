export function preserves(previous, proposed) {
  if (proposed.length > 96) return false;
  let index = 0;
  for (const step of proposed) if (step === previous[index]) index++;
  return index === previous.length;
}
