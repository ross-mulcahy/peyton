import test from 'node:test';
import assert from 'node:assert/strict';
import { temporaryWorkspace } from './temporary-workspace.mjs';
import { createStore, fail } from '../lib/store.mjs';
import { createQueue, queueBlockers } from '../lib/queue.mjs';
import { dispatchHold, dispatchUnit } from '../lib/dispatch-plan.mjs';
import {
  dispatchAllocation,
  workerProject,
  outcomeScope,
  unitBudgetHold,
  correctionHold
} from '../lib/mission-budget.mjs';
import { ticketView } from '../lib/ticket-folder.mjs';

const project = {
  id: 'p',
  workspace: 'personal',
  autonomy: 'L4',
  isolation: 'ticket',
  path: '/original',
  folderAccess: { mode: 'read-write', path: '/original' },
  testProfile: { enabled: true }
};
const ticket = {
  id: 't',
  projectId: 'p',
  workspace: 'personal',
  questions: [],
  dependencies: [],
  requirements: 'Store data',
  acceptance: '1) Store rows 2) Find rows 3) Purge rows',
  title: 'Rows',
  status: 'ready',
  revision: 1,
  provider: 'codex',
  phases: [{ id: 'p1', name: 'Build', status: 'pending' }]
};
async function fixture(t, startRun) {
  const { dir, cleanup } = await temporaryWorkspace(t, 'peyton-dispatch-');
  const store = createStore(dir);
  cleanup.defer(() => store.close());
  const queue = createQueue({
    store,
    startRun,
    canRun: () => true,
    quote: async () => {
      throw fail('Missing connector', 409);
    },
    notify: () => {}
  });
  cleanup.defer(() => queue.close());
  store.put('projects', project);
  return { store, queue };
}

test('queue and launch agree on a single checked repair after 350,769 tokens and preserve independent re-review', async t => {
  const launched = [];
  const { store, queue } = await fixture(t, async input => {
    launched.push(input);
    return { id: 'fix' };
  });
  const target = {
    ...ticket,
    condition: 'review_changes',
    workCopy: { status: 'active', folder: '/original', path: '/tree' }
  };
  const phase = target.phases[0];
  const mission = {
    id: 'autopilot:p',
    projectId: 'p',
    ticketIds: ['t'],
    level: 'L4',
    status: 'running',
    runId: 'm',
    offlineRecovery: true,
    limits: { localWorkers: true, subscriptionOnly: true, maxTokens: 500000, ticketTokens: 500000, maxMinutes: 60 },
    scope: outcomeScope(project),
    startedAt: new Date().toISOString()
  };
  const view = workerProject(mission, target.id, ticketView(project, target));
  const input = { type: 'execute', provider: 'codex', accessMode: 'inherit' };
  const ref = {
    ticketId: target.id,
    projectId: project.id,
    phaseId: phase.id,
    revision: 1,
    context: { ticket: target, project: view },
    startedAt: '2026-01'
  };
  const unitFor = runs => dispatchUnit(store, mission, view, target, phase, runs, input, 'codex', true);
  const sha = 'a'.repeat(40);
  const build = {
    ...ref,
    id: 'b',
    type: 'execute',
    sourceCheckpoint: { changed: true, sha },
    unit: { ...unitFor([]), index: 2, passed: ['AC1', 'AC2'] }
  };
  const check = {
    ...ref,
    id: 'c',
    type: 'verification',
    status: 'succeeded',
    postBuild: { buildRunId: 'b', checkpoint: { sha } },
    report: {
      passed: true,
      checks: [{ kind: 'test', name: 'unit', passed: true, tests: { status: 'observed', count: 3 } }]
    },
    unitProgress: { sha, index: 2, passed: ['AC1', 'AC2', 'AC3'], counts: [], final: true }
  };
  const review = {
    ...ref,
    id: 'r',
    type: 'review',
    status: 'succeeded',
    startedAt: mission.startedAt,
    allowEdits: false,
    review: { verdict: 'changes_requested', criteria: [], findings: [] },
    reviewOf: { checkpoint: { sha, runId: 'b' } },
    usage: { inputTokens: 348082, outputTokens: 2687 }
  };
  store.put('tickets', target);
  store.put('local_settings', mission);
  for (const run of [build, check, review]) store.put('runs', run);
  const hold = () => dispatchHold(store, mission, project, target, phase, input);
  const budget = () => {
    const runs = store.all('runs');
    return dispatchAllocation(mission, runs, target, phase.id, input.type, { building: true, unit: unitFor(runs) });
  };
  assert.equal(hold(), '');
  assert.equal(budget().allowance, 49231);
  for (const [spent, expected] of [
    [352000, 48000],
    [352001, 0]
  ]) {
    store.put('runs', { ...review, usage: { inputTokens: spent, outputTokens: 0 } });
    assert.equal(budget().allowance, expected);
    assert.equal(hold(), expected ? '' : unitBudgetHold);
  }
  store.put('runs', review);
  store.put('queue', { ...queue.enqueue({ ticketId: target.id }), missionId: 'm' });
  await t.waitFor(() => assert.equal(queue.current('t').status, 'running', queue.current('t').reason));
  assert.equal(launched.length, 1);
  assert.equal(launched[0].type, 'execute');
  const repair = {
    ...build,
    startedAt: mission.startedAt,
    id: 'fix',
    unit: unitFor(store.all('runs')),
    sourceCheckpoint: { changed: false }
  };
  store.put('runs', repair);
  assert.equal(hold(), correctionHold);
  const nextSha = 'f'.repeat(40);
  const checkpoint = { sha: nextSha, runId: 'fix' };
  store.put('runs', {
    ...repair,
    sourceCheckpoint: { changed: true, sha: nextSha },
    usage: { inputTokens: 49231, outputTokens: 0 }
  });
  const pending = { ...phase, reviewPending: { checkpoint, checksRunId: 'verified' } };
  const reReview = () =>
    dispatchHold(store, mission, project, { ...target, phases: [pending] }, pending, {
      type: 'review',
      provider: 'auto'
    });
  assert.match(reReview(), /Retry held/);
  store.put('runs', { ...check, id: 'verified', postBuild: { buildRunId: 'fix', checkpoint } });
  assert.equal(reReview(), '');
});

test('blocked plans, declined quotes and unavailable providers leave independent tickets runnable', async t => {
  const started = [];
  const { store, queue } = await fixture(t, async input => {
    if (input.ticketId === 'offline')
      throw Object.assign(fail('Adapter unavailable', 409), { providerUnavailable: true });
    started.push(input.ticketId);
    return { id: 'active' };
  });
  for (const patch of [
    { id: 'draft', requirements: '' },
    { id: 'paid', provider: 'deepseek' },
    { id: 'offline' },
    { id: 'ready' }
  ]) {
    store.put('tickets', { ...ticket, ...patch });
    queue.enqueue({ ticketId: patch.id });
  }
  await t.waitFor(() => assert.equal(queue.current('ready').status, 'running', queue.current('ready').reason));
  assert.deepEqual(started, ['ready']);
  assert.equal(queue.current('draft').waitingOn, 'owner');
  assert.equal(queue.current('paid').waitingOn, 'external');
  assert.equal(queue.current('offline').waitingOn, 'external');
  assert.equal(queue.current('ready').status, 'running');
});

test('uncombined isolated prerequisites wait for a single base or checked integration', () => {
  const copies = ['a', 'b'].map(id => ({
    ...ticket,
    id,
    status: 'review',
    workCopy: { status: 'active', path: '/copy/' + id },
    verified: { revision: 1 },
    phases: [{ status: 'completed' }]
  }));
  const dependent = { ...ticket, dependencies: ['a', 'b'] };
  assert.deepEqual(queueBlockers(dependent, copies, project), copies);
  assert.deepEqual(queueBlockers(dependent, copies, { ...project, integration: true }), []);
  assert.deepEqual(queueBlockers(dependent, copies, { ...project, autonomy: 'L3', integration: true }), copies);
  copies[0].status = 'done';
  assert.deepEqual(queueBlockers(dependent, copies, project), []);
});
