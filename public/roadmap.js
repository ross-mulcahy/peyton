// Only a delivery with a host timestamp can start a weekly observation period.
// Sleeping for several weeks never banks extra work.
export function weeklyReviewAt(row) {
  return Math.max(Date.parse(row.verifiedAt), Date.parse(row.ownership?.weeklySince)) + 7 * 86400000;
}

export function roadmap(row, history, site) {
  if (!row.product) return [];
  const answered = new Set(
    history.flatMap(g => [
      ...(g.dismissedIdeas ?? []).map(d => g.product?.ideas[d.index]?.change?.toLowerCase()),
      ...(g.feedbackFor && g.ideaIndex != null
        ? [history.find(h => h.id === g.feedbackFor)?.product?.ideas[g.ideaIndex]?.change?.toLowerCase()]
        : [])
    ])
  );
  const incident =
    history.some(h => h.repairOf) || site?.healthHistory?.some(h => ['blocked', 'rolled_back'].includes(h.status));
  const watch = site?.outcomeWatch;
  const recovering = (incident || watch?.missed > 0) && !(watch?.streak >= 3);
  const focus = recovering ? 'reliability' : 'usability';
  return row.product.ideas
    .map((idea, index) => ({ ...idea, index }))
    .filter(idea => !answered.has(idea.change.toLowerCase()))
    .sort((a, b) => Number(b.focus === focus) - Number(a.focus === focus));
}
