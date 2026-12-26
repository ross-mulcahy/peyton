const tick = n => Number.isSafeInteger(n) && n >= 0;
export function validTimeline(rows) {
  if (!Array.isArray(rows)) return false;
  const reservations = [];
  for (const row of rows) {
    if (!row || typeof row.port !== 'string' || !row.port.length || !tick(row.start) || !tick(row.end) || row.start >= row.end) return false;
    const { port, start, end, created = start } = row;
    const until = row.released ?? end;
    if (!tick(created) || !tick(until) || created > start || until < created || until > end) return false;
    if (reservations.some(a =>
      port === a.port && Math.max(start,a.start) < Math.min(end,a.end) &&
      Math.max(created,a.created) < Math.min(until,a.until)
    )) return false;
    reservations.push({port,start,end,created,until});
  }
  return true;
}
