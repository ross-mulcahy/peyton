import test from 'node:test';
import assert from 'node:assert/strict';
import { appConnectorMarkup } from '../public/app-connector.js';
import {
  recentProjects,
  rememberProject,
  recentIds,
  primaryAction,
  ticketSignals,
  ticketStatusSummary,
  runOutcome
} from '../public/ui-state.js';
test('saved attachment permission is a Peyton adapter blocker, not another owner approval', () => {
  const ticket = {
    id: 'a',
    projectId: 'p',
    status: 'ready',
    revision: 1,
    baseline: {},
    phases: [{ id: 'b', name: 'Build', status: 'pending' }],
    questions: [],
    dependencies: [],
    decisionReviews: [],
    condition: 'blocked',
    executionBlocker: { owner: 'peyton', reason: 'Adapter unavailable', nextAction: 'Implement it' },
    appCheckAccess: {
      state: 'adapter-blocked',
      detail: 'Attachment access is already approved. Peyton owns this technical blocker.'
    }
  };
  const data = {
    projects: [{ id: 'p', signing: { bundle: 'build/Peyton Mail.app' } }],
    tickets: [ticket],
    runs: [],
    queue: []
  };
  assert.equal(primaryAction(ticket, data).key, 'results');
  const summary = ticketStatusSummary(ticket, data);
  assert.equal(summary.owner, 'Peyton');
  assert.match(summary.headline, /Approved access/);
  assert.doesNotMatch(appConnectorMarkup(ticket, data), /app-connector-preview/);
  assert.match(summary.next, /already approved/);
  assert.equal(appConnectorMarkup(ticket, data), '', 'do not duplicate the summary in a second panel');
  const checked = {
    ...data,
    runs: [
      {
        ticketId: ticket.id,
        type: 'verification',
        revision: 1,
        status: 'succeeded',
        report: { passed: true, checks: [{ kind: 'native-smoke', passed: true, connectorSaveAsFixturePassed: true }] }
      }
    ]
  };
  assert.match(appConnectorMarkup(ticket, checked), /Review corrected app/);
  assert.equal(ticketStatusSummary(ticket, checked).owner, 'You');
  const failed = {
    ...checked,
    runs: [...checked.runs, { ticketId: ticket.id, revision: 1, type: 'verification', status: 'failed' }]
  };
  assert.doesNotMatch(appConnectorMarkup(ticket, failed), /Review corrected app/);
  const unapproved = { ...ticket, appCheckAccess: null };
  assert.equal(primaryAction(unapproved, data).key, 'app-connector');
  assert.match(appConnectorMarkup(unapproved, data), /app-connector-preview/);
});
test('recent projects are deduplicated, Space-specific, recover from stale entries and limited to five', () => {
  const projects = Array.from({ length: 7 }, (_, i) => ({
    id: `p${i}`,
    workspace: 'personal',
    updatedAt: `2026-12-0${i + 1}`
  }));
  projects.push({ id: 'work', workspace: 'work', updatedAt: '2026-12-09' });
  assert.deepEqual(
    recentProjects(projects, 'personal', ['p0', 'work', 'p0', 'deleted', 'p1']).map(p => p.id),
    ['p0', 'p1', 'p6', 'p5', 'p4']
  );
  const map = new Map(),
    storage = { getItem: k => map.get(k), setItem: (k, v) => map.set(k, v) };
  rememberProject(storage, projects[1]);
  rememberProject(storage, projects[0]);
  rememberProject(storage, projects[1]);
  assert.deepEqual(recentIds(storage, 'personal'), ['p1', 'p0']);
  assert.deepEqual(recentIds(storage, 'work'), []);
});
test('finished Build runs cannot make a pending Verify or an unaccepted ticket appear complete', () => {
  const ticket = {
    id: 'a',
    status: 'ready',
    revision: 2,
    baseline: {},
    phases: [
      { id: 'b', name: 'Build', status: 'completed' },
      { id: 'v', name: 'Verify', status: 'pending' }
    ],
    questions: [],
    decisionReviews: [],
    dependencies: []
  };
  const data = {
    runs: [
      {
        ticketId: 'a',
        type: 'execute',
        status: 'succeeded',
        phaseId: 'b',
        revision: 2,
        result: { outcome: 'completed', summary: 'Everything is done!' }
      }
    ],
    tickets: [ticket],
    queue: []
  };
  let summary = ticketStatusSummary(ticket, data);
  assert.match(summary.headline, /Verify pending/);
  assert.deepEqual(summary.completed, ['Build']);
  assert.deepEqual(summary.remaining, ['Verify', 'Your final acceptance']);
  assert.equal(summary.owner, 'You');
  assert.match(summary.next, /Nothing is currently running or queued/);
  ticket.phases[1].status = 'completed';
  summary = ticketStatusSummary(ticket, data);
  assert.match(summary.headline, /awaiting acceptance/);
  assert.equal(summary.owner, 'You');
  ticket.status = 'done';
  summary = ticketStatusSummary(ticket, data);
  assert.equal(summary.headline, 'Accepted — ticket complete');
  assert.equal(summary.owner, 'Nobody');
  assert.deepEqual(summary.remaining, []);
});
test('ticket summaries identify the next owner for active work, assessments, answers, queue gates and manual phases', () => {
  const original = {
    id: 'a',
    status: 'ready',
    revision: 1,
    baseline: {},
    phases: [{ id: 'p', name: 'Verify', status: 'pending' }],
    questions: [],
    decisionReviews: [],
    dependencies: []
  };
  const cases = [
    [
      { runs: [{ ticketId: 'a', status: 'running', type: 'execute', provider: 'codex', phaseName: 'Verify' }] },
      {},
      /running/,
      'Peyton · Codex'
    ],
    [{}, { decisionReviews: [{ status: 'pending' }] }, /queued/, 'Peyton'],
    [
      {},
      { decisionReviews: [{ status: 'ready', proposal: { action: 'resume' } }] },
      /your approval to continue/,
      'You'
    ],
    [{}, { decisionReviews: [{ status: 'failed' }] }, /stopped/, 'You'],
    [{}, { questions: [{ answer: '' }] }, /your answer/, 'You'],
    [{ queue: [{ ticketId: 'a', status: 'queued' }] }, {}, /queued/, 'Peyton'],
    [{ queue: [{ ticketId: 'a', status: 'queued' }], queueSettings: { paused: true } }, {}, /Queue paused/, 'You'],
    [{ queue: [{ ticketId: 'a', status: 'awaiting_approval' }] }, {}, /paid-call approval/, 'You'],
    [{ queue: [{ ticketId: 'a', status: 'paused', reason: 'Review coverage.' }] }, {}, /Ticket paused/, 'You'],
    [{}, { dependencies: ['missing'] }, /prerequisites/, 'Prerequisite ticket owners'],
    [
      {},
      { phases: [{ id: 'p', name: 'Inspect', status: 'pending', assignment: { provider: 'manual' } }] },
      /requires your work/,
      'You'
    ]
  ];
  for (const [data, patch, headline, owner] of cases) {
    const ticket = { ...original, ...patch };
    const summary = ticketStatusSummary(ticket, { runs: [], queue: [], tickets: [ticket], ...data });
    assert.match(summary.headline, headline);
    assert.equal(summary.owner, owner);
  }
  const waiting = ticketStatusSummary(original, {
    runs: [],
    queue: [{ ticketId: 'a', status: 'queued' }],
    active: true
  });
  assert.match(waiting.next, /another active run/);
  assert.equal(waiting.running, false);
});
test('run labels distinguish a successful needs-input response, assessment, local checks and execution completion', () => {
  assert.equal(
    runOutcome({ status: 'succeeded', type: 'execute', result: { outcome: 'needs_input' } }),
    'Run ended — needs input'
  );
  assert.equal(runOutcome({ status: 'succeeded', type: 'execute', result: { outcome: 'completed' } }), 'Run finished');
  assert.equal(runOutcome({ status: 'succeeded', type: 'decision' }), 'Assessment finished');
  assert.equal(
    runOutcome({ status: 'succeeded', type: 'verification', report: { passed: true } }),
    'Automated checks passed'
  );
  assert.equal(runOutcome({ status: 'failed', type: 'execute' }), 'Run failed');
});
test('ticket next action prioritizes active work, unanswered questions and approvals over execution', () => {
  const ticket = {
    id: 'a',
    status: 'ready',
    requirements: 'Task',
    acceptance: 'Evidence',
    phases: [{ id: 'p', name: 'Build', status: 'pending' }],
    questions: [],
    notes: [],
    decisionReviews: [],
    dependencies: []
  };
  const data = { runs: [], tickets: [ticket], queue: [] };
  assert.equal(primaryAction(ticket, data).key, 'phases');
  ticket.questions = [{ id: 'q', answer: '' }];
  assert.equal(primaryAction(ticket, data).key, 'questions');
  ticket.decisionReviews = [{ id: 'r', status: 'ready' }];
  assert.equal(primaryAction(ticket, data).label, 'Review recommendation');
  data.runs = [{ id: 'run', ticketId: 'a', phaseName: 'Assessment', status: 'running' }];
  assert.equal(primaryAction(ticket, data).key, 'progress');
});
test('new-update signals ignore streaming event noise but track finished runs and assessment changes', () => {
  const ticket = { id: 'a', status: 'ready', questions: [], notes: [], decisionReviews: [] };
  const run = { id: 'r', ticketId: 'a', type: 'execute', status: 'running', events: [] };
  const data = { runs: [run], queue: [] };
  const first = ticketSignals(ticket, data);
  run.events.push({ text: 'Progress' });
  assert.deepEqual(ticketSignals(ticket, data), first);
  run.status = 'succeeded';
  assert.notEqual(ticketSignals(ticket, data).results, first.results);
  ticket.decisionReviews.push({ id: 'd', status: 'ready' });
  assert.notEqual(ticketSignals(ticket, data).questions, first.questions);
});

test('accepted tickets cannot retain attention badges from stale queue or condition state', async () => {
  const { ticketNeedsAttention, ticketQueueAttention } = await import('../public/ui-state.js');
  const ticket = {
    id: 'done',
    status: 'done',
    condition: 'needs_input',
    questions: [{ answer: '' }],
    phases: [{ name: 'Verify', status: 'completed' }],
    decisionReviews: [{ status: 'failed' }],
    dependencies: []
  };
  const data = { runs: [], queue: [{ ticketId: ticket.id, status: 'paused' }], tickets: [ticket] };
  assert.equal(ticketNeedsAttention(ticket, data, true), false);
  assert.equal(ticketQueueAttention(ticket, data), false);
  assert.equal(primaryAction(ticket, data).key, 'results');
  assert.equal(ticketStatusSummary(ticket, data).owner, 'Nobody');
  assert.deepEqual(ticketStatusSummary(ticket, data).remaining, []);
  assert.equal(ticketNeedsAttention({ ...ticket, status: 'ready' }, data), true);
  assert.equal(
    ticketNeedsAttention(
      { ...ticket, status: 'review', condition: '', questions: [], decisionReviews: [] },
      { queue: [] }
    ),
    true
  );
});
