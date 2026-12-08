import assert from 'node:assert/strict';
export const assessment = (overrides = {}) => ({
  summary: 'The saved clarification is consistent with the ticket scope.',
  action: 'no_change',
  phaseId: '',
  questions: [],
  revision: { title: '', requirements: '', acceptance: '', phases: [] },
  tickets: [],
  ...overrides
});
export async function resolveAssessment(f, ticketId, resolution = 'approve') {
  for (let i = 0; i < 300; i++) {
    const ticket = f.app.store.get('tickets', ticketId),
      review = ticket.decisionReviews?.at(-1);
    if (review?.status === 'ready') {
      const response = await f.request(`/api/tickets/${ticketId}/decision-reviews/${review.id}/resolve`, {
        resolution
      });
      assert.equal(response.status, 200, JSON.stringify(response.data));
      return response.data;
    }
    if (review && ['failed', 'awaiting_provider'].includes(review.status)) throw Error(review.error || review.status);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw Error('Decision review did not finish.');
}
