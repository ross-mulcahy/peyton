import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server.mjs';
import {
  autonomyLevels,
  autonomyLevel,
  validateAutonomy,
  queueMode,
  autoApplicable,
  verificationStamp
} from '../lib/autonomy.mjs';
import { suspendRestoredAuthority } from '../lib/backups.mjs';
import { dependencyOrder } from '../lib/autopilot.mjs';
import { autonomyLevels as uiLevels, autonomyField, projectAutonomy } from '../public/autonomy.js';
import { assessment } from './decision-helpers.mjs';

const result = { outcome: 'completed', summary: 'Done.', deliverables: ['A document.'], questions: [] };

test('autonomy levels default to L1 and reject unknown levels', () => {
  assert.equal(autonomyLevel({}), 'L1');
  assert.equal(autonomyLevel({ autonomy: 'L9' }), 'L1');
  assert.equal(autonomyLevel({ autonomy: 'L0' }), 'L0');
  assert.equal(validateAutonomy(undefined), 'L1');
  assert.equal(validateAutonomy('L0'), 'L0');
  assert.throws(() => validateAutonomy('L9'), /L0 to L4/);
  assert.equal(validateAutonomy('L2'), 'L2');
  assert.equal(validateAutonomy('L3'), 'L3');
  assert.equal(validateAutonomy('L4'), 'L4');
  assert.equal(queueMode({ autonomy: 'L0' }, 'continue'), 'one');
  assert.equal(queueMode({ autonomy: 'L1' }, 'one'), 'one');
  assert.equal(queueMode({}, undefined), 'continue');
});

test('the browser copy of the levels matches the server', () => {
  assert.deepEqual(uiLevels, autonomyLevels);
  assert.equal(projectAutonomy(null), 'L1');
  const markup = String(autonomyField({ autonomy: 'L0' }));
  assert.match(markup, /<option value="L0" selected/);
  assert.doesNotMatch(markup, /disabled/);
});

test('a restored backup drops autopilot levels back to L1', () => {
  const project = { id: 'p', path: '', autonomy: 'L3' };
  assert.deepEqual(suspendRestoredAuthority(project, new Date().toISOString()), ['autopilot']);
  assert.equal(project.autonomy, 'L1');
  assert.deepEqual(suspendRestoredAuthority({ id: 'q', path: '', autonomy: 'L0' }, new Date().toISOString()), []);
});

async function fixture(t, worker) {
  const dir = await mkdtemp(join(tmpdir(), 'peyton-autonomy-'));
  const app = createApp({
    dataDir: dir,
    connectionOptions: { env: {} },
    checkCodex: async () => ({ available: true }),
    workers: { codex: worker }
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${app.server.address().port}`,
    token = (await (await fetch(url + '/api/state')).json()).csrf;
  const request = async (path, body, method = 'POST') => {
    const response = await fetch(url + path, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json', 'X-Peyton-Token': token },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    return { status: response.status, data: await response.json() };
  };
  const state = async () => (await request('/api/state', undefined, 'GET')).data;
  const until = async predicate => {
    for (let i = 0; i < 400; i++) {
      const s = await state();
      if (predicate(s)) return s;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw Error('Expected condition did not arrive');
  };
  return { app, request, state, until };
}
const twoPhases = projectId => ({
  projectId,
  title: 'Two phases',
  requirements: 'Produce text.',
  acceptance: 'The text is verified.',
  provider: 'codex',
  phases: [
    { name: 'Build', assignment: { provider: 'codex', model: '', effort: 'medium' } },
    { name: 'Verify', assignment: { provider: 'codex', model: '', effort: 'medium' } }
  ]
});

test('an L0 project pauses after each phase even when the queue entry asked to continue', async t => {
  const { request, until } = await fixture(t, args => (args.run.type === 'decision' ? assessment() : result));
  const rejected = await request('/api/projects', { name: 'Too far', workspace: 'personal', autonomy: 'L9' });
  assert.equal(rejected.status, 400);
  const project = (await request('/api/projects', { name: 'Ask first', workspace: 'personal', autonomy: 'L0' })).data;
  assert.equal(project.autonomy, 'L0');
  const kept = (
    await request(`/api/projects/${project.id}`, { name: 'Ask first', expectedUpdatedAt: project.updatedAt }, 'PATCH')
  ).data;
  assert.equal(kept.autonomy, 'L0');
  const ticket = (await request('/api/tickets', twoPhases(project.id))).data;
  const job = (await request('/api/queue', { ticketId: ticket.id, mode: 'continue' })).data;
  assert.equal(job.mode, 'one');
  const s = await until(s => s.queue[0]?.status === 'paused');
  assert.equal(s.runs.filter(run => run.type === 'execute').length, 1);
});

test('only low-risk decision reviews are applied by Peyton', () => {
  assert.equal(autoApplicable(assessment({ action: 'resume' })), true);
  assert.equal(autoApplicable(assessment({ action: 'ready_for_review' })), true);
  assert.equal(autoApplicable(assessment({ action: 'resume', questions: ['Which one?'] })), false);
  assert.equal(
    autoApplicable(
      assessment({ action: 'resume', questionAnswers: [{ questionId: 'q', answer: 'a', sourceIds: [] }] })
    ),
    true
  );
  for (const action of ['reopen', 'revise', 'follow_up', 'clarify', 'authorize'])
    assert.equal(autoApplicable(assessment({ action })), false, action);
  assert.equal(autoApplicable(assessment({ action: 'resume', permissionRequest: { capability: 'x' } })), false);
});

test('a ticket is verified only when checks and an approving review follow its last change', () => {
  const ticket = { id: 't', revision: 1 };
  const build = {
    id: 'b',
    ticketId: 't',
    revision: 1,
    type: 'execute',
    status: 'succeeded',
    claimCheck: { passed: true },
    result: { evidence: { filesChanged: ['a.js'] } }
  };
  const checks = {
    id: 'c',
    ticketId: 't',
    revision: 1,
    type: 'verification',
    status: 'succeeded',
    postBuild: { buildRunId: 'b' },
    report: { passed: true, checks: [{ kind: 'test', passed: true, tests: { status: 'observed', count: 1 } }] }
  };
  const review = {
    id: 'r',
    ticketId: 't',
    revision: 1,
    type: 'review',
    status: 'succeeded',
    reviewOf: { buildRunIds: ['b'] },
    review: { verdict: 'approve', criteria: [{ id: 'AC1', status: 'met', evidence: 'app.js:1' }], followUps: 2 }
  };
  assert.deepEqual(verificationStamp(ticket, [build, checks, review]), {
    revision: 1,
    buildRunId: 'b',
    checksRunId: 'c',
    reviewRunId: 'r',
    followUps: 2
  });
  for (const reviewOf of [
    { buildRunIds: ['different'] },
    { buildRunIds: ['b'], truncated: true },
    { buildRunIds: ['b'], checksRunId: 'different' }
  ])
    assert.equal(verificationStamp(ticket, [build, checks, { ...review, reviewOf }]), null);
  for (const criteria of [
    [],
    [...review.review.criteria, ...review.review.criteria],
    [{ id: 'AC1', status: 'unclear', evidence: 'unknown' }],
    [{ id: 'AC2', status: 'met', evidence: 'app.js:1' }]
  ])
    assert.equal(
      verificationStamp(ticket, [build, checks, { ...review, review: { ...review.review, criteria } }]),
      null
    );
  for (const report of [
    null,
    { passed: true, checks: [] },
    { passed: true, checks: [{ kind: 'test', passed: true, tests: { status: 'unknown', count: null } }] }
  ])
    assert.equal(verificationStamp(ticket, [build, { ...checks, report }, review]), null);
  assert.equal(
    verificationStamp(ticket, [
      build,
      checks,
      { ...review, review: { ...review.review, reviewerVerdict: 'changes_requested' } }
    ]),
    null
  );
  assert.equal(verificationStamp(ticket, [{ ...build, claimCheck: undefined }, checks, review]), null);
  assert.equal(verificationStamp(ticket, [build, review]), null);
  assert.equal(verificationStamp(ticket, [build, checks]), null);
  assert.equal(verificationStamp(ticket, [checks, review, build]), null);
  assert.equal(verificationStamp({ ...ticket, revision: 2 }, [build, checks, review]), null);
  assert.equal(
    verificationStamp(ticket, [{ ...build, result: { evidence: { filesChanged: [] } } }, checks, review]),
    null
  );
});

test('AU-10: L1 and L2 continue automatically after an answer; L0 still waits', async t => {
  for (const autonomy of ['L0', 'L1', 'L2']) {
    let asked = false;
    const { app, request, until } = await fixture(t, args => {
      if (args.run.type === 'decision') return assessment({ action: 'resume' });
      if (!asked) {
        asked = true;
        return { ...result, outcome: 'needs_input', questions: ['Which audience?'] };
      }
      return result;
    });
    const project = (await request('/api/projects', { name: 'Autopilot', workspace: 'personal', autonomy })).data;
    const ticket = (await request('/api/tickets', twoPhases(project.id))).data;
    await request('/api/queue', { ticketId: ticket.id, mode: 'continue' });
    let s = await until(s => s.queue[0]?.status === 'paused');
    const question = s.tickets[0].questions[0];
    const saved = await request(`/api/tickets/${ticket.id}/answers`, {
      answers: [{ questionId: question.id, expectedAnswer: '', answer: 'Beginners' }]
    });
    assert.equal(saved.status, 200);
    if (autonomy === 'L0') {
      s = await until(s => s.tickets[0].decisionReviews?.at(-1)?.status === 'ready');
      await new Promise(resolve => setTimeout(resolve, 100));
      assert.equal(app.store.get('tickets', ticket.id).decisionReviews.at(-1).status, 'ready');
      continue;
    }
    s = await until(s => s.queue[0]?.status === 'completed');
    const review = s.tickets[0].decisionReviews.at(-1);
    assert.equal(review.status, 'applied');
    assert.equal(review.appliedBy, 'peyton');
    assert.equal(s.tickets[0].status, 'review');
  }
});

test('autopilot orders tickets prerequisites first and keeps project order otherwise', () => {
  const tickets = [
    { id: 'c', dependencies: ['b'] },
    { id: 'a', dependencies: [] },
    { id: 'b', dependencies: ['a', 'gone'] },
    { id: 'd' }
  ];
  assert.deepEqual(
    dependencyOrder(tickets).map(ticket => ticket.id),
    ['a', 'b', 'c', 'd']
  );
});

test('AU-13: accepting an L3 prerequisite resumes its waiting child on the original mission', async t => {
  const { request, until } = await fixture(t, () => result);
  const project = (await request('/api/projects', { name: 'Delivery', workspace: 'personal', autonomy: 'L3' })).data;
  const first = (await request('/api/tickets', twoPhases(project.id))).data;
  const child = (
    await request('/api/tickets', { ...twoPhases(project.id), title: 'Dependent', dependencies: [first.id] })
  ).data;
  await request('/api/projects/' + project.id + '/autopilot', { action: 'start' });
  const stopped = await until(s => s.autopilot[0]?.stopKind === 'waiting');
  const ready = stopped.tickets.find(t => t.id === first.id);
  const accepted = await request('/api/tickets/' + first.id + '/review', {
    decision: 'accept',
    revision: ready.revision,
    expectedUpdatedAt: ready.updatedAt
  });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.data));
  const finished = await until(s => s.tickets.find(t => t.id === child.id)?.status === 'review');
  assert.equal(finished.autopilot[0].runId, stopped.autopilot[0].runId);
  assert.equal(finished.autopilot[0].startedAt, stopped.autopilot[0].startedAt);
});

test('AU-13: accepting a prerequisite preserves a manual pause on the waiting ticket', async t => {
  const { request, until, state } = await fixture(t, () => result);
  const project = (await request('/api/projects', { name: 'Manual hold', workspace: 'personal', autonomy: 'L3' })).data;
  const first = (await request('/api/tickets', twoPhases(project.id))).data;
  const child = (
    await request('/api/tickets', { ...twoPhases(project.id), title: 'Dependent', dependencies: [first.id] })
  ).data;
  await request('/api/projects/' + project.id + '/autopilot', { action: 'start' });
  const stopped = await until(s => s.autopilot[0]?.stopKind === 'waiting');
  const job = stopped.queue.find(j => j.ticketId === child.id);
  assert.equal((await request('/api/queue/' + job.id + '/pause', {})).status, 200);
  const ready = stopped.tickets.find(t => t.id === first.id);
  assert.equal(
    (
      await request('/api/tickets/' + first.id + '/review', {
        decision: 'accept',
        revision: ready.revision,
        expectedUpdatedAt: ready.updatedAt
      })
    ).status,
    200
  );
  const after = await state();
  assert.equal(after.autopilot[0].status, 'stopped');
  assert.equal(after.queue.find(j => j.id === job.id).manualPause, true);
  assert.equal(
    after.runs.some(r => r.ticketId === child.id),
    false
  );
});

test('AU-14: L4 waits for a successful replacement phase then releases the original mission, once', async t => {
  let failed = false;
  const { request, until } = await fixture(t, () => {
    if (!failed) {
      failed = true;
      throw Error('Shared tool unavailable');
    }
    return result;
  });
  const project = (await request('/api/projects', { name: 'Repair', workspace: 'personal', autonomy: 'L4' })).data;
  for (const title of ['First', 'Other']) await request('/api/tickets', { ...twoPhases(project.id), title });
  const route = '/api/projects/' + project.id + '/autopilot';
  assert.equal((await request(route, { action: 'start', plan: ['stale'] })).status, 409);
  const started = await request(route, { action: 'start', maxMinutes: 20, maxTokens: 40000 });
  assert.equal(started.status, 200);
  const stopped = await until(s => s.autopilot[0]?.stopKind === 'failed');
  assert.equal(stopped.runs.length, 1);
  assert.equal(stopped.queue.filter(j => j.autopilotPaused).length, 1);
  const job = stopped.queue.find(j => j.waitingOn === 'failure');
  assert.equal((await request('/api/queue/' + job.id + '/resume', {})).status, 200);
  const end = await until(s => s.autopilot[0]?.status === 'finished');
  const mission = end.autopilot[0];
  assert.equal(mission.runId, started.data.runId);
  assert.deepEqual(mission.limits, { maxMinutes: 20, maxTokens: 40000, ticketTokens: 40000 });
  assert.equal(mission.recoveries.length, 1);
  assert.equal(end.tickets.filter(t => t.status === 'review').length, 2);
  assert.equal(end.controls[0].resume, 1);
  assert.equal(end.controls[0].mission, 1);
});

test('AU-14: owner disarms recovery and a later successful phase cannot restart held work', async t => {
  let failed = false;
  const { request, until } = await fixture(t, () => {
    if (!failed) {
      failed = true;
      throw Error('Shared tool unavailable');
    }
    return result;
  });
  const project = (await request('/api/projects', { name: 'Hold', workspace: 'personal', autonomy: 'L4' })).data;
  for (const title of ['First', 'Other']) await request('/api/tickets', { ...twoPhases(project.id), title });
  const route = '/api/projects/' + project.id + '/autopilot';
  await request(route, { action: 'start' });
  const stopped = await until(s => s.autopilot[0]?.stopKind === 'failed');
  assert.equal((await request(route, { action: 'disarm' })).status, 200);
  const job = stopped.queue.find(j => j.waitingOn === 'failure');
  await request('/api/queue/' + job.id + '/resume', {});
  const end = await until(s => s.queue.find(j => j.id === job.id).status === 'completed');
  assert.equal(end.autopilot[0].stopKind, 'stopped');
  assert.equal(end.queue.find(j => j.id !== job.id).status, 'paused');
  assert.equal(end.autopilot[0].recoveries.length, 0);
});

test('AU-20: a prerequisite resolved during a dispatch pause wakes only the original L4 mission', async t => {
  const { request, until, state } = await fixture(t, () => result);
  const project = (await request('/api/projects', { name: 'Paused delivery', workspace: 'personal', autonomy: 'L4' }))
    .data;
  const parent = (await request('/api/tickets', twoPhases(project.id))).data;
  const child = (
    await request('/api/tickets', { ...twoPhases(project.id), title: 'Dependent', dependencies: [parent.id] })
  ).data;
  const route = '/api/projects/' + project.id + '/autopilot';
  const preflight = await request(route, undefined, 'GET');
  assert.equal(preflight.data.rows.find(row => row.ticketId === child.id).status, 'waiting');
  const started = await request(route, {
    action: 'start',
    plan: preflight.data.plan,
    maxMinutes: 12,
    maxTokens: 40000
  });
  assert.equal(started.status, 200);
  const waiting = await until(s => s.autopilot[0]?.stopKind === 'waiting');
  const ready = waiting.tickets.find(t => t.id === parent.id);
  await request('/api/queue/settings', { paused: true });
  assert.equal(
    (
      await request('/api/tickets/' + parent.id + '/review', {
        decision: 'accept',
        revision: ready.revision,
        expectedUpdatedAt: ready.updatedAt
      })
    ).status,
    200
  );
  assert.equal((await state()).autopilot[0].status, 'stopped');
  await request('/api/queue/settings', { paused: false });
  const finished = await until(s => s.autopilot[0]?.status === 'finished');
  assert.equal(finished.tickets.find(t => t.id === child.id).status, 'review');
  for (const field of ['startedAt', 'runId', 'limits'])
    assert.deepEqual(finished.autopilot[0][field], started.data[field]);
});

test('AU-20: startup dispatches a queued L4 continuation without an HTTP write and leaves interrupted work held', async t => {
  const { createStore } = await import('../lib/store.mjs');
  const { outcomeScope } = await import('../lib/mission-budget.mjs');
  const { planSignature } = await import('../lib/queue.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'peyton-resume-'));
  const disk = createStore(dir),
    now = new Date().toISOString();
  const project = disk.put('projects', {
    id: 'fixture',
    name: 'Restart',
    workspace: 'personal',
    autonomy: 'L4',
    path: '',
    createdAt: now,
    updatedAt: now
  });
  const ticketIds = [];
  for (const status of ['queued', 'running']) {
    const item = disk.newTicket(project, { title: status });
    const ticket = disk.put('tickets', {
      ...item,
      ...twoPhases(project.id),
      title: status,
      status: 'ready',
      phases: [{ ...twoPhases(project.id).phases[0], id: 'build', status: 'pending' }]
    });
    ticketIds.push(ticket.id);
    disk.put('queue', {
      id: status,
      projectId: project.id,
      ticketId: ticket.id,
      workspace: 'personal',
      mode: 'continue',
      status,
      accessMode: 'inherit',
      runIds: [],
      signature: planSignature(ticket, project),
      first: ticket.phases[0].assignment,
      firstPhaseId: 'build',
      createdAt: now,
      updatedAt: now
    });
  }
  const key = 'autopilot:' + project.id;
  disk.put('local_settings', {
    id: key,
    projectId: project.id,
    runId: 'original',
    level: 'L4',
    scope: outcomeScope(project),
    ticketIds,
    status: 'running',
    startedAt: now,
    limits: { maxMinutes: 10, maxTokens: 40000 },
    checks: [],
    repairs: []
  });
  disk.close();
  const app = createApp({
    dataDir: dir,
    connectionOptions: { env: {} },
    checkCodex: async () => ({ available: true }),
    workers: { codex: async () => result }
  });
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  for (let i = 0; i < 400 && app.store.get('local_settings', key).status === 'running'; i++)
    await new Promise(r => setTimeout(r, 15));
  assert.equal(app.store.get('queue', 'running').status, 'paused');
  assert.equal(app.store.get('queue', 'queued').status, 'completed', app.store.get('queue', 'queued').reason);
  assert.deepEqual(
    app.store.all('runs').map(r => r.ticketId),
    [ticketIds[0]]
  );
  assert.equal(app.store.get('local_settings', key).runId, 'original');
});
