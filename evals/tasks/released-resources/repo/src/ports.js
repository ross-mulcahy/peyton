export function validTimeline(rows) {
  const active = rows.filter(row => row.released == null);
  return active.every((a, i) => active.slice(i+1).every(b => a.port !== b.port || a.end <= b.start || b.end <= a.start));
}
