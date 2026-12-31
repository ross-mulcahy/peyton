import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkedInteraction } from '../lib/server/delivery-evidence.mjs';
import { planRecovery } from '../lib/server/objectives.mjs';
import { validateResult } from '../lib/workers.mjs';
import { managerStatus, managerCard } from '../public/delivery-manager.js';
import { managedReview } from '../public/next-step.js';
import { submitObjective } from '../public/objectives.js';
import { runBrowserChecks } from '../lib/browser-verification.mjs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryWorkspace } from './temporary-workspace.mjs';
import { parseJourney, appendFeedbackSteps } from '../lib/goal-browser.mjs';
import { privateCheckHost } from '../lib/goal-deployment.mjs';
import { browserSetup } from '../lib/verification.mjs';

const member = { projectId: 'id', workspace: 'work', provider: 'codex' };
const row = {
  ...member,
  id: 'goal',
  status: 'planning',
  recoverPlanning: true,
  runId: 'plan',
  grantId: null,
  expiresAt: new Date(100000).toISOString()
};
const run = {
  ...member,
  id: 'plan',
  status: 'interrupted',
  type: 'scope',
  allowEdits: false,
  automaticPlan: { objectiveId: 'goal' }
};

test('planning recovery is bounded, preserves consent and never replays paid or imported work', () => {
  assert.equal(Date.parse(planRecovery(row, run, 0).retryAt), 15000);
  const repair = { ...row, repairOf: 'source', productSource: 'source', repairTree: 'tree', failedRelease: 'failed' };
  assert.equal(planRecovery(repair, run, 0).planRetries, 1);
  assert.equal(planRecovery({ ...repair, productSource: 'unrelated' }, run, 0), null);
  assert.equal(planRecovery({ ...repair, grantId: 'paid' }, run, 0), null);
  assert.equal(Date.parse(planRecovery({ ...row, planRetries: 1 }, run, 0).retryAt), 60000);
  for (const change of [
    { planRetries: 2 },
    { grantId: 'paid' },
    { repairOf: 'source' },
    { status: 'cancelled' },
    { recoverPlanning: false },
    { runId: 'different' },
    { ticketIds: ['one'] },
    { workspace: 'personal' }
  ])
    assert.equal(planRecovery({ ...row, ...change }, run, 0), null);
  for (const change of [
    { status: 'cancelled' },
    { status: 'failed' },
    { allowEdits: true },
    { imported: true },
    { planHold: 'held' },
    { billing: { uncertain: true } },
    { type: 'execute' },
    { automaticPlan: { objectiveId: 'other' } }
  ])
    assert.equal(planRecovery(row, { ...run, ...change }, 0), null);
  assert.equal(planRecovery(row, run, 95000), null);
});

test('technical work is kept with Peyton while customer choices and authorization stay visible', () => {
  const check = (...questions) =>
    validateResult({ summary: 'Remaining steps', outcome: 'needs_input', deliverables: [], questions }, 'execute');
  const held = check('Can you run the test suite?', 'Please install the project dependencies.');
  assert.equal(held.outcome, 'blocked');
  assert.deepEqual(held.questions, []);
  assert.equal(held.blocker.owner, 'peyton');
  const mixed = check('Please run npm test.', 'Should we show overdue bills first?');
  assert.deepEqual(mixed.questions, ['Should we show overdue bills first?']);
  assert.deepEqual(mixed.internalTasks, ['Please run npm test.']);
  for (const q of [
    'Can you allow access to my account?',
    'Can you run the test suite and approve publication?',
    'Should we run the test suite?',
    'What is the budget?'
  ])
    assert.deepEqual(check(q).questions, [q]);
});

test('the manager distinguishes paused, unconfirmed, verified and accepted work and binds feedback to the displayed version', async () => {
  const project = { id: 'id', name: '<Rackbook>', workspace: 'work', updatedAt: 'now' };
  const completed = {
    ...row,
    updatedAt: 'result',
    status: 'delivered',
    brief: 'Show missing backups',
    ticketIds: ['t'],
    proof: [{ ticketId: 't', revision: 2, tree: 'tree' }]
  };
  const ticket = {
    ...member,
    id: 't',
    objectiveId: 'goal',
    status: 'review',
    revision: 2,
    verified: { revision: 2, tree: 'tree' }
  };
  const data = {
    objectives: [completed],
    tickets: [ticket],
    reviewSettings: { enabled: true, provider: 'codex' },
    connections: { codex: { available: true } },
    providerPolicies: { work: ['codex'] }
  };
  const state = { data, workspace: 'work' };
  const view = () => String(managerCard(state, project, 0));
  assert.ok(managedReview(ticket, data));
  assert.match(view(), /This meets my goal/);
  assert.doesNotMatch(view(), /<Rackbook>/);
  assert.equal(managerStatus(data, { ...project, workspace: 'personal' }), null);
  completed.acceptedAt = 'later';
  assert.match(view(), /You accepted this result/);
  assert.match(view(), /Give feedback/);
  assert.doesNotMatch(view(), /This meets my goal/);
  ticket.revision++;
  assert.doesNotMatch(view(), /Give feedback/);
  assert.ok(!managedReview(ticket, data));
  ticket.revision--;
  completed.release = 'broken';
  assert.doesNotMatch(view(), /Ready for you to try|Give feedback/);
  const overdue = {
    ...member,
    active: completed.release,
    objectiveId: completed.id,
    status: 'healthy',
    nextCheckAt: new Date(0).toISOString()
  };
  data.projectSites = [overdue];
  assert.match(view(), /Give feedback/);
  assert.match(view(), /check the app before using your feedback/);
  assert.doesNotMatch(view(), /Ready for you to try|This meets my goal|private app is healthy/);
  for (const patch of [
    { stopped: true },
    { status: 'blocked' },
    { active: 'other' },
    { objectiveId: 'older' },
    { rolledBack: true }
  ]) {
    data.projectSites = [{ ...overdue, ...patch }];
    assert.doesNotMatch(view(), /Give feedback/);
  }
  data.projectSites = [
    {
      ...overdue,
      active: 'stable',
      previous: 'broken',
      rolledBack: true,
      restorePoint: {
        release: 'stable',
        replacement: 'broken',
        dataOnly: true,
        undo: true,
        at: new Date().toISOString(),
        id: 'data-test'
      }
    }
  ];
  assert.match(view(), /Undo data restore/);
  assert.match(view(), /Your saved data is back/);
  assert.doesNotMatch(view(), /return to the newer version|This meets my goal/i);
  data.projectSites = [];
  data.objectives.push({ ...row, id: 'second', status: 'queued' });
  data.queueSettings = { paused: true };
  assert.match(view(), /Work is paused/);
  const expiresAt = new Date(Date.now() + 360000).toISOString();
  Object.assign(data.objectives.at(-1), {
    feedbackFor: completed.id,
    expiresAt,
    ownership: { parent: completed.id, remaining: 1, healthyChecks: 3 },
    brief: 'Show projected consumption.\nInternal planning detail.'
  });
  Object.assign(data, {
    projectSites: [
      { ...member, active: 'broken', objectiveId: completed.id, status: 'healthy', nextCheckAt: expiresAt }
    ]
  });
  assert.match(view(), /Open app/);
  assert.match(view(), /Stop future improvements/);
  assert.doesNotMatch(view(), /This meets my goal|Give feedback|Internal planning detail/);
  const current = data.objectives.at(-1);
  current.expiresAt = new Date(0).toISOString();
  current.ownership = { parent: completed.id, weeklySince: new Date(0).toISOString(), healthyChecks: 3 };
  assert.match(view(), /Weekly improvements are on/);
  assert.match(view(), /Stop future improvements/);
  current.ownership.renew = true;
  current.roadmapReviews = [
    {
      since: current.ownership.weeklySince,
      status: 'empty',
      current: { attempts: 6, succeeded: 4, conflicts: 2, days: 2 },
      target: 'saveSuccess'
    }
  ];
  assert.match(view(), /no new improvement/);
  assert.match(view(), /4 of 6 saves/);
  assert.match(view(), /2 conflicts/);
  current.ownership.stoppedAt = 'today';
  assert.doesNotMatch(view(), /Stop future improvements/);
  data.projectSites[0].status = 'suspect';
  assert.doesNotMatch(view(), /Open app/);
  assert.match(managerStatus(data, project, 1).status, /decision/);
  let sent;
  await submitObjective(
    { dataset: { objective: 'id' } },
    {
      brief: 'Remind me sooner',
      deliveryId: 'goal',
      deliveryAt: 'result',
      feedback: 'yes',
      provider: 'codex',
      deploy: 'off'
    },
    state,
    async (path, body) => {
      sent = { path, body };
    }
  );
  assert.equal(sent.path, '/api/projects/id/objectives');
  assert.equal(sent.body.deliveryAt, 'result');
  assert.equal(sent.body.feedback, true);
  assert.equal(sent.body.workspace, 'work');
  assert.equal(sent.body.deploy, false);
});

test(
  'a static success message cannot stand in for a working interaction on either screen',
  { timeout: 60000 },
  async t => {
    if (process.env.PEYTON_REQUIRE_CHROME !== '1' && !(await browserSetup()).available)
      return t.skip('Chrome is unavailable.');
    const config = parseJourney(
      JSON.stringify({
        steps: [
          { action: 'click', testId: 'check' },
          { action: 'text', testId: 'answer', value: 'Current' }
        ]
      })
    );
    const check = async (initial, feedbackStart = 0) =>
      runBrowserChecks(config, {
        requireOutcome: true,
        feedbackStart,
        monitorOnly: true,
        root: '',
        output: '',
        webRoot: 'web',
        onEvent: () => {},
        signal: new AbortController().signal,
        launch: undefined,
        serve: async () =>
          privateCheckHost(
            new Map([
              [
                '/index.html',
                {
                  contentType: 'text/html',
                  body: Buffer.from(
                    `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><button data-testid="check" onclick="document.querySelector('output').textContent='Current'">Check</button><output data-testid="answer">${initial}</output>`
                  )
                }
              ]
            ])
          )
      });
    const bad = await check('Current');
    assert.equal(bad.passed, false);
    assert.equal(bad.viewports.length, 2);
    assert.ok(bad.viewports.every(v => v.outcomeStep === 0 && v.error.includes('visible result')));
    const ok = await check('Pending');
    assert.equal(ok.passed, true);
    assert.deepEqual(
      ok.viewports.map(v => v.outcomeStep),
      [2, 2]
    );
    const { dir } = await temporaryWorkspace(t, 'peyton-extra-');
    const name = 'test/peyton-feedback.steps.json';
    const extra = JSON.stringify({
      steps: [
        { action: 'click', testId: 'check' },
        { action: 'text', testId: 'answer', value: 'Current' }
      ]
    });
    await mkdir(join(dir, 'test'));
    await writeFile(join(dir, name), extra);
    const start = await appendFeedbackSteps(dir, { [name]: { size: extra.length } }, config);
    assert.equal(start, 3);
    const both = await check('Pending', start);
    assert.equal(both.passed, true, JSON.stringify(both.viewports));
    assert.deepEqual(
      both.viewports.map(v => [v.originalOutcome, v.outcomeStep]),
      [
        [2, 5],
        [2, 5]
      ]
    );
    config.steps.at(-1).action = 'visible';
    assert.equal((await check('Pending', start)).passed, false);
    await assert.rejects(appendFeedbackSteps(dir, { [name]: { size: 20000 } }, config), /16 KiB/);
  }
);

test('both screens need a recorded passing outcome step before a private delivery', () => {
  const viewports = ['desktop', 'mobile'].map(name => ({ name, passed: true, outcomeStep: 2 }));
  const checks = viewports.flatMap(({ name: viewport }) => [
    { viewport, passed: true },
    { viewport, passed: true }
  ]);
  const report = { passed: true, checks: [{ kind: 'browser-ui', passed: true, viewports, checks }] };
  assert.equal(checkedInteraction(report), true);
  for (const step of [undefined, 0, 1, 3, 2.1]) {
    viewports[1].outcomeStep = step;
    assert.equal(checkedInteraction(report), false);
  }
  viewports[1].outcomeStep = 2;
  checks[1].passed = false;
  assert.equal(checkedInteraction(report), false);
});

test('deleting an extra recovery copy submits the confirmation only for the chosen site and Space', async () => {
  const calls = [];
  const values = { action: 'dismissRecovery', restoreId: 'repair-3-id', updatedAt: 'current', confirmDismiss: 'yes' };
  await submitObjective({ dataset: { site: 'id' } }, values, { workspace: 'work' }, async (...args) =>
    calls.push(args)
  );
  assert.deepEqual(calls, [['/api/projects/id/private-site', { ...values, workspace: 'work' }]]);
});
