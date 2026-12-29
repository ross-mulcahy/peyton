// Only a delivery with a host timestamp can start a weekly observation period.
// Sleeping for several weeks never banks extra work.
export function weeklyReviewAt(row) {
  return Math.max(Date.parse(row.verifiedAt), Date.parse(row.ownership?.weeklySince)) + 7 * 86400000;
}

export function roadmap(row, history, site) {
  if (!row.product) return [];
  const answered = new Set(
    history.flatMap(g => [
      g.ownership?.proposal?.change?.toLowerCase(),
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

export function reviewSummary(review) {
  const picked = review.proposal;
  const summary = picked
    ? [picked.change, picked.benefit, picked.measure].join(' ')
    : review.status === 'empty'
      ? 'Peyton found no new improvement worth building this time.'
      : review.status === 'reserved'
        ? 'Peyton set aside this week’s review. No change has been selected.'
        : 'Peyton could not verify a new improvement this time.';
  const sample = s =>
    s.succeeded + ' of ' + s.attempts + ' saves succeeded over ' + s.days + (s.days === 1 ? ' day' : ' days');
  const details = [summary];
  if (review.checks?.passed) details.push(review.checks.passed + ' automatic checks passed on this release.');
  if (review.current?.attempts) details.push(sample(review.current) + '.');
  if (review.outcome !== 'insufficient' && review.previous)
    details.push('Previously, ' + sample(review.previous) + '.');
  if (review.cooldownUntil)
    details.push(
      'Peyton is pausing work on save conflicts until ' + new Date(review.cooldownUntil).toLocaleDateString() + '.'
    );
  else if (review.target)
    details.push('Peyton prioritised conflicting edits after ' + review.current.conflicts + ' conflicts.');
  return details.join(' ');
}
