export function ticketBaseline(ticket, at, sourceRunId = null) {
  const fields = ['title', 'requirements', 'acceptance', 'priority', 'provider', 'dependencies', 'phases', 'revision'];
  return {
    at,
    sourceRunId,
    ...Object.fromEntries(
      fields.map(key => [key, structuredClone(ticket[key] ?? (key === 'dependencies' ? [] : null))])
    )
  };
}
export const reviewUnresolved = ticket =>
  (ticket.decisionReviews ?? []).some(review =>
    ['pending', 'awaiting_provider', 'running', 'ready', 'failed', 'interrupted'].includes(review.status)
  );
