import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore } from '../lib/store.mjs';
import { buildPrompt, codexResultSchema, validateResult } from '../lib/workers.mjs';
import { projectHistory, createProjectHistory } from '../public/project-history.js';
import { healthFields } from '../lib/server/site-monitor.mjs';
const at = '2026-01-02T03:04:05.000Z';
const member = { projectId: 'p', workspace: 'work', createdAt: at, updatedAt: at };
const project = { id: 'p', workspace: 'work', name: 'Control Deck', brief: 'Watch services', createdAt: at };
const choice = { choice: 'Use a local copy', reason: 'Preserve existing data' };
test('delivery is delegated within the selected mode and reports are never grants', () => {
  const scope = { type: 'scope', project, brief: 'Add alerts', allowEdits: false };
  const delegated = buildPrompt({ ...scope, delegatedPlan: true });
  assert.match(delegated, /The customer owns the outcome. Peyton owns delivery/);
  assert.match(delegated, /Never assign setup/);
  assert.match(delegated, /queues the authorized plan automatically/);
  assert.doesNotMatch(delegated, /after the owner approves them/);
  assert.match(buildPrompt(scope), /after the owner approves them/);
  assert.ok(codexResultSchema({ type: 'execute' }).required.includes('deliveryDecisions'));
  const base = { summary: 'A saved report.', outcome: 'completed', questions: [], deliverables: [] };
  const check = deliveryDecisions => validateResult({ ...base, deliveryDecisions }, 'execute');
  assert.equal(check(undefined).deliveryDecisions, undefined);
  assert.deepEqual(check([{ ...choice, approved: true }]).deliveryDecisions, [choice]);
  for (const value of [
    null,
    {},
    [null],
    [{ ...choice, reason: ' ' }],
    [{ ...choice, choice: 'a'.repeat(501) }],
    Array(9).fill(choice)
  ])
    assert.throws(() => check(value), /Invalid delivery decision/);
});
test('retained ticket, queue and goal transitions survive stale writes and restart without copying payloads', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'peyton-trace-'));
  let store = createStore(dir);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const tables = [
    ['tickets', 't', 'inbox', 'ready', 'review'],
    ['queue', 'j', 'queued', 'blocked', 'completed'],
    ['local_settings', 'project-objective:p', 'queued', 'held', 'delivered']
  ];
  for (const [table, id, start, middle, end] of tables) {
    const first = { ...member, phases: [], id, status: start, ticketId: 't', extra: 'do not copy' };
    store.put(table, first);
    const held = { ...first, status: middle, reason: 'Waiting for a check' };
    store.put(table, held);
    assert.deepEqual(store.get(table, id), held);
    store.put(table, { ...first, status: end });
    store.put(table, { ...first, status: end });
  }
  store.close();
  store = createStore(dir);
  for (const [table, id, start, middle] of tables) {
    const steps = store.get(table, id).statusHistory;
    assert.deepEqual(
      steps.map(s => s.status),
      [start, middle]
    );
    assert.equal(steps[1].reason, 'Waiting for a check');
    assert.doesNotMatch(JSON.stringify(steps), /do not copy/);
  }
});
test('history follows plans, corrections, evidence and reviews only inside the active project and Space', () => {
  const ticket = {
    ...member,
    id: 'ticket',
    title: 'Build alerts',
    status: 'review',
    dependencies: ['foreign'],
    questions: [{ question: 'Notify when?', answer: 'After two checks', createdAt: at, answeredAt: at }],
    changeLog: [{ at, previousText: 'Immediately', text: 'After two checks' }],
    decisionReviews: [
      {
        status: 'applied',
        appliedBy: 'peyton',
        proposal: { summary: 'Reuse the selected channel' },
        resolvedAt: at,
        runId: 'wrong'
      }
    ],
    revisionHistory: [{ at, revision: 1, title: 'First attempt' }]
  };
  const run = {
    ...member,
    id: 'r',
    ticketId: ticket.id,
    type: 'execute',
    status: 'succeeded',
    endedAt: at,
    result: { summary: 'Done', deliveryDecisions: [{ ...choice, choice: '<img onerror=alert()>' }] }
  };
  const data = {
    projects: [
      {
        ...project,
        decisions: [
          { id: 'one', text: 'Earlier choice', createdAt: at },
          { id: 'two', supersedes: 'one', text: 'Later choice', rationale: 'Reduce noise', createdAt: at }
        ]
      }
    ],
    tickets: [
      ticket,
      { ...ticket, id: 'foreign', workspace: 'personal', title: 'PRIVATE' },
      { ...ticket, id: 'gone', deletedAt: at, title: 'PRIVATE' }
    ],
    runs: [
      run,
      {
        ...member,
        id: 'plan',
        type: 'scope',
        status: 'succeeded',
        imported: true,
        importedTicketIds: ['ticket', 'foreign', 'gone'],
        endedAt: at
      },
      ...[
        { projectId: 'other' },
        { workspace: 'personal' },
        { ticketId: 'foreign' },
        { ticketId: 'gone' },
        { deletedAt: at }
      ].map((x, i) => ({ ...run, ...x, id: 'wrong' + (i || ''), result: { summary: 'PRIVATE' } }))
    ],
    queue: [{ ...member, ticketId: 'ticket', status: 'paused', reason: 'Checking the build' }]
  };
  data.autopilot = [
    {
      ...member,
      progress: {
        replans: [
          { id: 'ticket', runId: 'r', at, trigger: 'review', stage: 'verified' },
          { id: 'foreign', runId: 'wrong', stage: 'PRIVATE' }
        ]
      },
      delivery: { at, receipts: [{ ticketId: 'ticket', checksRunId: 'r', tests: 7 }] }
    }
  ];
  data.projectSites = [
    {
      ...member,
      healthHistory: [{ at, status: 'healthy', recovery: 'reconnected' }],
      restoreHistory: [false, true].map(undo => ({
        at,
        snapshotAt: at,
        dataOnly: true,
        undo,
        from: 'stable',
        release: 'stable'
      }))
    }
  ];
  data.objectives = [
    ...(data.objectives ?? []),
    {
      ...member,
      id: 'weekly',
      createdAt: at,
      ownership: { weeklySince: at, stoppedAt: at },
      ownershipEvents: [
        { at, action: 'weekly' },
        { at, action: 'stop' }
      ]
    }
  ];
  const model = projectHistory(data, 'work', 'p');
  for (const title of ['Saved data restored', 'Data restore undone'])
    assert.match(model.entries.find(e => e.title === title).detail, /Kept version stable/);
  assert.equal(model.entries.filter(e => e.title === 'Weekly improvements enabled').length, 1);
  assert.equal(model.entries.filter(e => e.title === 'Future improvements stopped').length, 1);
  assert.ok(model.entries.some(e => e.title === 'Private connection restored and checked'));
  assert.equal(model.entries.find(e => e.title.startsWith('Repair plan')).run, run);
  assert.equal(model.entries.find(e => e.detail === '7 tests passed').ticket, ticket);
  assert.equal(model.status, 'Some work is on hold');
  assert.equal(projectHistory(data, 'personal', 'p'), null);
  assert.equal(projectHistory(data, 'work', 'other'), null);
  assert.deepEqual(model.entries.find(e => e.kind === 'plan' && e.run)?.related, [ticket]);
  const entry = model.entries.find(e => e.title.startsWith('Worker decision'));
  assert.equal(entry.ticket, ticket);
  assert.equal(entry.run, run);
  const markup = String(createProjectHistory({ state: { workspace: 'work', projectId: 'p', data } }).view());
  for (const phrase of [
    'Earlier project decision · replaced',
    'Reduce noise',
    'Answer corrected',
    'First attempt',
    'applied by Peyton',
    'Checking the build',
    '&lt;img',
    'Preserve existing data',
    'View run and evidence'
  ])
    assert.ok(markup.includes(phrase), phrase);
  assert.doesNotMatch(markup, /PRIVATE|wrong|<img|foreign/);
});
test('a different healthy release is visible even when the status is unchanged', () => {
  const check = active => ({ active, status: 'healthy', at });
  const a = healthFields({}, check('first'));
  const b = healthFields(a, check('first'));
  const c = healthFields(b, check('second'));
  assert.deepEqual(
    c.healthHistory.map(e => e.release),
    ['first', 'second']
  );
});

test('retaining and dismissing the extra repair copy leaves dated events scoped to the right project', () => {
  const event = { at, snapshotAt: at, release: 'repaired', failed: 'failed-version', dataOnly: true };
  const data = {
    projects: [project],
    tickets: [],
    runs: [],
    objectives: [],
    projectSites: [
      {
        ...member,
        restoreHistory: [
          { ...event, retained: true },
          { ...event, dismissed: true }
        ]
      }
    ]
  };
  const entries = projectHistory(data, 'work', 'p').entries;
  for (const title of ['Extra recovery copy kept', 'Extra recovery copy deleted'])
    assert.match(entries.find(e => e.title === title).detail, /Failed version failed-v/);
  data.projectSites[0].workspace = 'personal';
  assert.ok(!projectHistory(data, 'work', 'p').entries.some(e => e.title.startsWith('Extra recovery')));
});
