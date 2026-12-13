import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewView } from '../public/review-view.js';

const run = (id, type, status = 'succeeded') => ({
  id,
  type,
  phaseId: 'build',
  phaseName: 'Build',
  status,
  provider: 'local',
  startedAt: '2026-12-12T12:00:00Z',
  result: { summary: id, deliverables: [] },
  artifacts: []
});
const view = overrides =>
  String(
    reviewView({
      ticket: {
        id: 'fixture',
        revision: 1,
        status: 'review',
        requirements: 'Requirements',
        acceptance: 'Acceptance <script>unsafe</script>',
        phases: []
      },
      project: { name: 'Fixture' },
      runs: [],
      older: [],
      feedback: '</textarea><script>unsafe</script>',
      waitingReview: false,
      active: false,
      canAccept: true,
      canRequest: true,
      completed: [],
      checkScreenshots: () => '',
      screenshots: () => '',
      providerName: p => p,
      date: d => d,
      ...overrides
    })
  );

test('review keeps the latest failed worker and separate checks visible before earlier attempts', () => {
  const markup = view({
    runs: [
      run('earlier-worker', 'execute'),
      run('latest-worker', 'execute', 'failed'),
      run('latest-check', 'verification')
    ]
  });
  const current = markup.slice(markup.indexOf('id="review-evidence"'), markup.indexOf('id="artifact-preview"'));
  assert.match(current, /latest-worker/);
  assert.match(current, /Run failed · latest attempt/);
  assert.match(current, /latest-check/);
  assert.doesNotMatch(current, /earlier-worker/);
  const history = markup.slice(markup.indexOf('<summary>Earlier attempts'));
  assert.match(history, /earlier-worker/);
  assert.match(markup, /<details class="context-disclosure"><summary>Earlier attempts/);
});

test('compact review preserves disabled decision gates, criteria and escaped unsaved feedback', () => {
  const markup = view({ waitingReview: true, active: true, canAccept: false, canRequest: false });
  assert.match(markup, /value="accept" disabled/);
  assert.match(markup, /value="request_changes" disabled/);
  assert.match(markup, /Resolve Peyton’s decision assessment/);
  assert.match(markup, /A run is active/);
  assert.match(markup, /Acceptance &lt;script&gt;unsafe&lt;\/script&gt;/);
  assert.match(markup, /&lt;\/textarea&gt;&lt;script&gt;unsafe/);
  assert.doesNotMatch(markup, /<script>/);
  assert.ok(markup.indexOf('Acceptance criteria') < markup.indexOf('id="review-decision"'));
});
