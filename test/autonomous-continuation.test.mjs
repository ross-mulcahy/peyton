import test from 'node:test';
import assert from 'node:assert/strict';
import { automaticDecision } from '../lib/autonomy.mjs';
import { coveringPermission } from '../lib/project-permissions.mjs';
import { createAutopilot } from '../lib/autopilot.mjs';
import { assessment } from './decision-helpers.mjs';

const request = {
  capability: 'authenticated-testing',
  resource: 'Synthetic account',
  actions: ['read status'],
  limits: 'Read only; no messages or changes.'
};
const project = {
  id: 'p',
  path: '/synthetic',
  autonomy: 'L1',
  permissions: [{ id: 'g', projectId: 'p', projectPath: '/synthetic', status: 'approved', ...request }]
};
const ticket = {
  id: 't',
  status: 'ready',
  questions: [],
  phases: [
    { id: 'b', status: 'completed' },
    { id: 'v', status: 'pending' }
  ]
};
const job = { id: 'j', mode: 'continue', status: 'paused', waitingOn: 'owner' };
const options = overrides => ({
  project,
  ticket,
  job,
  paused: false,
  review: { proposal: assessment({ action: 'resume' }) },
  ...overrides
});

test('AU-10, VF-02: exact saved authority is reused; altered scope and file access require the owner', () => {
  assert.equal(coveringPermission(project, request).id, 'g');
  for (const changed of [
    { resource: 'Other account' },
    { limits: 'Allow changes' },
    { actions: ['send mail'] },
    { capability: 'external-changes' },
    { capability: 'file-read' }
  ])
    assert.equal(coveringPermission(project, { ...request, ...changed }), null);
  assert.equal(coveringPermission({ ...project, path: '/other' }, request), null);
  assert.equal(
    coveringPermission({ ...project, permissions: [{ ...project.permissions[0], status: 'revoked' }] }, request),
    null
  );
  assert.equal(
    automaticDecision(
      options({ review: { proposal: assessment({ action: 'authorize', permissionRequest: request }) } })
    ),
    true
  );
  assert.equal(
    automaticDecision(
      options({
        review: {
          proposal: assessment({ action: 'authorize', permissionRequest: { ...request, limits: 'Different limits' } })
        }
      })
    ),
    false
  );
});

test('AU-04, AU-10: routine continuation and repair retain owner Stop, scope, questions and final acceptance', () => {
  assert.equal(automaticDecision(options()), true);
  const sourcedAnswer = {
    waitForAnswers: true,
    proposal: assessment({
      action: 'no_change',
      questionAnswers: [{ questionId: 'q', answer: 'Saved answer', sourceIds: ['k-aaaaaaaaaaaa'] }]
    })
  };
  const unanswered = { ...ticket, questions: [{ id: 'q', answer: '' }] };
  assert.equal(automaticDecision(options({ ticket: unanswered, review: sourcedAnswer })), true);
  assert.equal(
    automaticDecision(options({ ticket: unanswered, review: sourcedAnswer, job: { ...job, manualPause: true } })),
    false
  );
  assert.equal(
    automaticDecision(options({ review: { proposal: assessment({ action: 'reopen', phaseId: 'b' }) } })),
    true
  );
  for (const override of [
    { project: { ...project, autonomy: 'L0' } },
    { paused: true },
    { job: null },
    { job: { ...job, mode: 'one' } },
    { job: { ...job, pauseRequested: true } },
    { job: { ...job, manualPause: true } },
    { job: { ...job, reason: 'Paused by you.' } },
    { job: { ...job, waitingOn: undefined } },
    { ticket: { ...ticket, status: 'done' } },
    { ticket: { ...ticket, questions: [{ id: 'q', question: 'Choose a price', answer: '' }] } },
    { review: { proposal: assessment({ action: 'revise' }) } },
    { review: { proposal: assessment({ action: 'follow_up' }) } },
    { review: { proposal: assessment({ action: 'reopen', phaseId: 'missing' }) } }
  ])
    assert.equal(automaticDecision(options(override)), false, JSON.stringify(override));
  const mission = {
    status: 'stopped',
    stopKind: 'waiting',
    startedAt: new Date(0).toISOString(),
    ticketIds: ['t'],
    waiting: [{ ticketId: 't' }],
    limits: { maxMinutes: 1, maxTokens: 1000 }
  };
  assert.equal(automaticDecision(options({ mission, clock: 1000 })), true);
  assert.equal(automaticDecision(options({ mission, clock: 60000 })), false);
  assert.equal(automaticDecision(options({ mission: { ...mission, status: 'running' }, clock: 60000 })), false);
  assert.equal(automaticDecision(options({ mission: { ...mission, stopKind: 'stopped' }, clock: 1000 })), false);
  assert.equal(
    automaticDecision(
      options({
        mission,
        clock: 1000,
        runs: [{ ticketId: 't', startedAt: new Date(10).toISOString(), usage: { inputTokens: 1000, outputTokens: 0 } }]
      })
    ),
    false
  );
});

test('TK-04: waiting mission resumes without resetting its identity, clock or consumed token budget', () => {
  const state = {
    id: 'autopilot:p',
    projectId: 'p',
    runId: 'original',
    status: 'stopped',
    stopKind: 'waiting',
    startedAt: new Date(1000).toISOString(),
    limits: { maxMinutes: 1, maxTokens: 1000 },
    ticketIds: ['t'],
    waiting: [{ ticketId: 't' }]
  };
  const rows = new Map([[state.id, state]]);
  const store = {
    get: (_, id) => rows.get(id),
    put: (_, row) => (rows.set(row.id, row), row),
    all: table =>
      table === 'runs'
        ? [{ ticketId: 't', startedAt: new Date(2000).toISOString(), usage: { inputTokens: 900, outputTokens: 0 } }]
        : [],
    where: () => []
  };
  const autopilot = createAutopilot({ store, queue: { current: () => null }, notify: () => {}, clock: () => 3000 });
  const resumed = autopilot.resumeAfterOwner('p', 't');
  assert.equal(resumed.runId, 'original');
  assert.equal(resumed.startedAt, state.startedAt);
  assert.deepEqual(resumed.limits, state.limits);
  autopilot.close();
  rows.set(state.id, state);
  const expired = createAutopilot({ store, queue: { current: () => null }, notify: () => {}, clock: () => 61000 });
  assert.equal(expired.resumeAfterOwner('p', 't'), null);
  assert.equal(rows.get(state.id).status, 'stopped');
  expired.close();
});
