import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, realpath, readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { createApp } from '../server.mjs';
import { validateReview, reviewFeedback, reviewPrompt } from '../lib/code-review.mjs';
import { expectedCriteria } from '../lib/review-proof.mjs';
import { folderHolder } from '../lib/queue.mjs';

const approve = {
  verdict: 'approve',
  summary: 'Each criterion is shown by the change.',
  criteria: [{ id: 'AC1', status: 'met', evidence: 'app.js:1 returns 2' }],
  findings: [{ severity: 'minor', file: 'app.js', line: 1, issue: 'Name could be clearer.', fix: 'Rename.' }]
};
const reject = {
  verdict: 'approve',
  summary: 'Looks fine overall.',
  criteria: [{ id: 'AC1', status: 'not_met', evidence: 'value is still 1' }],
  findings: [
    {
      severity: 'major',
      breaks: 'AC1',
      file: 'test/app.test.js',
      line: 3,
      issue: 'Test asserts nothing.',
      fix: 'Assert the value.'
    }
  ]
};

test('the verdict follows from findings, and feedback carries only blocking items', () => {
  assert.equal(validateReview(approve).verdict, 'approve');
  const review = validateReview(reject);
  assert.equal(review.verdict, 'changes_requested');
  assert.equal(review.reviewerVerdict, 'approve');
  const feedback = reviewFeedback(review);
  assert.match(feedback, /AC1 not met/);
  assert.match(feedback, /major \(breaks AC1\) test\/app\.test\.js:3/);
  assert.doesNotMatch(feedback, /Rename/);
  assert.throws(() =>
    validateReview({ ...approve, findings: [{ severity: 'urgent', file: '', line: 0, issue: '', fix: '' }] })
  );
  const prompt = reviewPrompt({
    ticket: { title: 'T', requirements: 'R', acceptance: 'AC1' },
    change: { text: 'diff', attempts: 1, truncated: false },
    checks: 'passed',
    canReadProject: false
  });
  assert.match(prompt, /find reasons it should not be accepted/);
  assert.match(prompt, /only have the text below/);
  // Cache-friendly: everything up to the ticket is identical across reviews of different tickets.
  const other = reviewPrompt({
    ticket: { title: 'Other', requirements: 'Different', acceptance: 'AC9' },
    change: { text: 'other diff', attempts: 2, truncated: true },
    checks: 'failed once',
    earlier: [{ criteria: [{ id: 'AC1', status: 'not_met', evidence: 'x' }], findings: [] }],
    canReadProject: false
  });
  const prefix = prompt.slice(0, prompt.indexOf('TICKET:'));
  assert.ok(prefix.length > 2000 && prefix.includes('Return JSON matching this schema'));
  assert.ok(other.startsWith(prefix));
});

async function fixture(
  t,
  {
    reviews,
    deepseek = false,
    autonomy,
    isolation,
    reviewerAvailable = true,
    decision = 'no_change',
    onBuild = () => null
  }
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'peyton-review-')));
  await writeFile(join(root, 'app.js'), 'export const value = 1;\n');
  const prompts = [],
    reviewers = [];
  let builds = 0;
  const build = async ({ run, prompt, directory, onEvent }) => {
    if (run.type === 'review') {
      reviewers.push({ provider: run.provider, prompt });
      return reviews(reviewers.length);
    }
    if (run.type === 'guidance') throw new Error('No ticket guidance in this fixture.');
    if (run.type === 'decision')
      return {
        summary: 'No change.',
        action: decision,
        phaseId: '',
        permissionRequest: null,
        questions: [],
        questionAnswers: [],
        revision: { title: '', requirements: '', acceptance: '', phases: [] },
        tickets: []
      };
    const special = onBuild(prompt);
    if (special === 'fail') throw new Error('Worker crashed in this fixture.');
    if (special === 'blocked')
      return {
        outcome: 'blocked',
        summary: 'Waiting on the sandbox fix.',
        deliverables: [],
        questions: [],
        permissionRequest: null,
        blocker: {
          kind: 'external_dependency',
          owner: 'peyton',
          reason: 'The sandbox fix is not merged yet.',
          nextAction: 'Resume once it is merged.'
        },
        evidence: { criteria: [], commandsRun: [], filesChanged: [] }
      };
    if (special === 'inspect')
      return {
        outcome: 'completed',
        summary: 'Inspected app.js; value is set.',
        deliverables: [],
        questions: [],
        permissionRequest: null,
        blocker: null,
        evidence: { criteria: [], commandsRun: [], filesChanged: [] }
      };
    builds++;
    prompts.push(prompt);
    await writeFile(join(directory, 'app.js'), `export const value = ${builds + 1};\n`);
    onEvent({ type: 'file_change', text: 'Edited app.js', changes: [{ path: 'app.js' }], status: 'completed' });
    return {
      outcome: 'completed',
      summary: 'BUILDER-ONLY SUMMARY: I am confident this is perfect.',
      deliverables: [],
      questions: [],
      permissionRequest: null,
      blocker: null,
      evidence: { criteria: [], commandsRun: [], filesChanged: ['app.js'] }
    };
  };
  const app = createApp({
    dataDir: root + '-data',
    connectionOptions: { env: {} },
    checkCodex: async () => ({ available: !builds || reviewerAvailable }),
    workers: { codex: build, deepseek: build, anthropic: build },
    verificationOptions: { commandImpl: async () => ({ passed: true, exitCode: 0, log: '1 passed', error: '' }) }
  });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
    await rm(root + '-data', { recursive: true, force: true });
    await rm(join(dirname(root), '.peyton-tickets', basename(root)), { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`,
    token = (await (await fetch(base + '/api/state')).json()).csrf;
  const post = async (path, body, status = 200) => {
    const r = await fetch(base + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Peyton-Token': token },
      body: JSON.stringify(body)
    });
    const data = await r.json();
    assert.equal(r.status, status, JSON.stringify(data));
    return data;
  };
  if (deepseek) {
    await post('/api/connections/deepseek', { apiKey: 'fake-test-only', model: 'test-paid' });
    await post('/api/billing/rates', { rates: [{ model: 'test-paid', inputUsd: 1, outputUsd: 1 }] });
  }
  const project = await post('/api/projects', {
    name: 'Review fixture',
    workspace: 'personal',
    autonomy,
    isolation,
    path: root,
    folderAccess: 'read-write',
    testProfile: {
      version: 1,
      commands: [{ name: 'unit tests', kind: 'test', argv: ['/usr/bin/true'] }],
      sources: ['app.js']
    }
  });
  const ticket = await post('/api/tickets', {
    projectId: project.id,
    title: 'Change the value',
    requirements: 'Set value to 2.',
    acceptance: 'AC1: value is 2.',
    provider: 'codex',
    phases: ['Build']
  });
  // Three independent review rounds can exceed six seconds on hosted macOS.
  const until = async (fn, tries = 6000) => {
    for (let i = 0; i < tries; i++) {
      if (fn()) return;
      await new Promise(r => setTimeout(r, 10));
    }
    throw Error('Timed out');
  };
  const queue = async () => {
    const job = await post('/api/queue', { ticketId: ticket.id, mode: 'continue' });
    await until(
      () =>
        ['completed', 'paused'].includes(app.store.get('queue', job.id).status) &&
        !app.store.all('runs').some(r => r.status === 'running')
    );
    return app.store.get('queue', job.id);
  };
  return {
    app,
    post,
    project,
    until,
    ticket,
    queue,
    prompts,
    reviewers,
    get builds() {
      return builds;
    }
  };
}

test('a passing change is reviewed in a fresh context before Build completes', async t => {
  const f = await fixture(t, { reviews: () => approve });
  const job = await f.queue();
  assert.equal(job.status, 'completed');
  assert.deepEqual(
    f.app.store.all('runs').map(r => r.type),
    ['execute', 'verification', 'review']
  );
  const review = f.app.store.all('runs')[2],
    ticket = f.app.store.get('tickets', f.ticket.id);
  assert.equal(review.provider, 'codex');
  assert.equal(review.allowEdits, false);
  assert.equal(review.review.verdict, 'approve');
  assert.match(f.reviewers[0].prompt, /value = 2/);
  assert.match(f.reviewers[0].prompt, /Automated checks passed/);
  assert.doesNotMatch(f.reviewers[0].prompt, /BUILDER-ONLY SUMMARY/);
  assert.equal(ticket.phases[0].status, 'completed');
  assert.match(ticket.phases[0].evidence, /Independent review approved/);
  // A workspace with independent review runs can be backed up (backups rejected review runs before v0.33.0).
  await f.post('/api/backups', {});
});

test('requested changes go back to the worker with the findings, then pause after two rounds', async t => {
  const f = await fixture(t, { reviews: n => (n === 1 ? reject : approve) });
  assert.equal((await f.queue()).status, 'completed');
  assert.equal(f.builds, 2);
  assert.match(f.prompts[1], /Test asserts nothing/);
  assert.match(f.reviewers[1].prompt, /attempt 2/);

  const g = await fixture(t, { reviews: () => reject });
  const job = await g.queue();
  assert.equal(job.status, 'paused');
  assert.match(job.reason, /requested changes 3 times/);
  assert.equal(g.builds, 3);
  assert.equal(g.app.store.get('tickets', g.ticket.id).phases[0].status, 'pending');
  // Running out of review rounds asks Peyton for ticket guidance.
  await g.until(() => g.app.store.get('tickets', g.ticket.id).guidance?.status === 'failed');
  assert.equal(g.app.store.get('tickets', g.ticket.id).guidance.signals[0].kind, 'review_rounds_exhausted');
});

test('DeepSeek reviews run automatically only within the per-ticket allowance, then Codex reviews', async t => {
  const f = await fixture(t, { reviews: () => approve, deepseek: true });
  assert.equal((await f.queue()).status, 'completed');
  const paid = f.app.store.all('runs').find(r => r.type === 'review');
  assert.equal(paid.provider, 'deepseek');
  assert.equal(paid.billing.approval, 'automatic-review-allowance');
  assert.ok(paid.billing.reservationUsd > 0);

  const g = await fixture(t, { reviews: () => approve, deepseek: true });
  await g.post('/api/review/settings', { enabled: true, provider: 'auto', deepseekMaxUsdPerTicket: 0 });
  assert.equal((await g.queue()).status, 'completed');
  const free = g.app.store.all('runs').find(r => r.type === 'review');
  assert.equal(free.provider, 'codex');
  assert.equal(free.billing, undefined);
  assert.match(free.reviewOf.fallback, /allowance/);
  await g.post('/api/review/settings', { enabled: true, provider: 'auto', deepseekMaxUsdPerTicket: 9 }, 400);
});

test('turning review off completes Build after the checks alone', async t => {
  const f = await fixture(t, { reviews: () => reject });
  await f.post('/api/review/settings', { enabled: false, provider: 'auto', deepseekMaxUsdPerTicket: 0.25 });
  assert.equal((await f.queue()).status, 'completed');
  assert.deepEqual(
    f.app.store.all('runs').map(r => r.type),
    ['execute', 'verification']
  );
});

test('unscoped findings are follow-ups but a conflicting reviewer verdict cannot authorize approval', () => {
  const review = validateReview({
    verdict: 'changes_requested',
    summary: 'Rare inputs are not handled.',
    criteria: [{ id: 'AC1', status: 'met', evidence: 'cli.js:4' }],
    findings: [
      { severity: 'blocker', breaks: '', file: 'cli.js', line: 9, issue: '1e309 overflows.', fix: 'Reject it.' },
      { severity: 'major', breaks: '  ', file: 'cli.js', line: 9, issue: 'NaN prints null.', fix: 'Reject it.' }
    ]
  });
  assert.equal(review.verdict, 'incomplete');
  assert.equal(review.reviewerVerdict, 'changes_requested');
  assert.equal(review.followUps, 2);
  const tied = validateReview({
    ...review,
    verdict: review.reviewerVerdict,
    findings: [
      { severity: 'major', breaks: 'AC2', file: 'cli.js', line: 3, issue: 'Flag ignored last.', fix: 'Scan all args.' }
    ]
  });
  assert.equal(tied.verdict, 'changes_requested');
  assert.match(reviewFeedback(tied), /Do not add handling for other inputs/);
});

test('later review rounds see their own earlier blocking items', () => {
  const earlier = [
    validateReview({
      verdict: 'changes_requested',
      summary: 'Accents',
      criteria: [{ id: 'AC1', status: 'met', evidence: 'x' }],
      findings: [
        {
          severity: 'major',
          breaks: 'AC1',
          file: 'name.js',
          line: 2,
          issue: 'Combining accents are kept.',
          fix: 'NFD.'
        },
        { severity: 'minor', breaks: '', file: 'name.js', line: 3, issue: 'Rename var.', fix: 'Rename.' }
      ]
    })
  ];
  const prompt = reviewPrompt({
    ticket: { title: 'T', requirements: 'R', acceptance: 'AC1' },
    change: { text: 'diff', attempts: 2, truncated: false },
    checks: 'passed',
    earlier,
    canReadProject: false
  });
  assert.match(prompt, /YOUR EARLIER REVIEWS/);
  assert.match(prompt, /Combining accents are kept/);
  assert.doesNotMatch(prompt, /Rename var/);
  assert.match(prompt, /Never object to a change your earlier review asked for/);
  assert.match(prompt, /anything you could have raised before is a follow-up/);
  assert.match(prompt, /Report every blocking problem in this pass/);
  const first = reviewPrompt({
    ticket: { title: 'T', requirements: 'R', acceptance: 'AC1' },
    change: { text: 'diff', attempts: 1, truncated: false },
    checks: 'passed',
    canReadProject: false
  });
  assert.doesNotMatch(first, /EARLIER REVIEWS/);
});

test('at L2 a verified ticket unblocks its dependants but still waits for the owner to accept it', async t => {
  for (const autonomy of ['L1', 'L2']) {
    const f = await fixture(t, { reviews: () => approve, autonomy });
    const dependant = await f.post('/api/tickets', {
      projectId: f.project.id,
      title: 'Build on the value',
      requirements: 'Use value.',
      acceptance: 'AC1: uses value.',
      provider: 'codex',
      phases: ['Build'],
      dependencies: [f.ticket.id]
    });
    const later = await f.post('/api/queue', { ticketId: dependant.id, mode: 'continue' });
    assert.equal((await f.queue()).status, 'completed');
    const first = f.app.store.get('tickets', f.ticket.id);
    assert.equal(first.status, 'review');
    assert.equal(first.verified.revision, first.revision);
    assert.equal(first.verified.followUps, 1);
    if (autonomy === 'L1') {
      await new Promise(r => setTimeout(r, 50));
      assert.equal(f.app.store.get('queue', later.id).status, 'blocked');
      continue;
    }
    await f.until(
      () =>
        f.app.store.get('queue', later.id).status === 'completed' &&
        !f.app.store.all('runs').some(r => r.status === 'running')
    );
    assert.equal(f.app.store.get('tickets', dependant.id).status, 'review');
    assert.equal(f.app.store.get('tickets', f.ticket.id).status, 'review');
    // Acceptance stays strict: the dependant cannot be accepted before its prerequisite.
    const fresh = f.app.store.get('tickets', dependant.id);
    const refused = await f.post(
      `/api/tickets/${dependant.id}/review`,
      { decision: 'accept', revision: fresh.revision, expectedUpdatedAt: fresh.updatedAt },
      409
    );
    assert.match(JSON.stringify(refused), /accepted prerequisites/);
  }
});

test('a prerequisite whose last phase is an AI verify phase is still verified for its dependants', async t => {
  const f = await fixture(t, {
    reviews: () => approve,
    autonomy: 'L2',
    onBuild: prompt => (prompt.includes('Complete only the current phase, "Verify"') ? 'inspect' : null)
  });
  const prerequisite = await f.post('/api/tickets', {
    projectId: f.project.id,
    title: 'Build then verify',
    requirements: 'Set value.',
    acceptance: 'AC1: value is set.',
    provider: 'codex',
    phases: ['Build', 'Verify']
  });
  const dependant = await f.post('/api/tickets', {
    projectId: f.project.id,
    title: 'Use the verified value',
    requirements: 'Use value.',
    acceptance: 'AC1: uses value.',
    provider: 'codex',
    phases: ['Build'],
    dependencies: [prerequisite.id]
  });
  const first = await f.post('/api/queue', { ticketId: prerequisite.id, mode: 'continue' });
  const later = await f.post('/api/queue', { ticketId: dependant.id, mode: 'continue' });
  await f.until(
    () =>
      ['completed', 'paused'].includes(f.app.store.get('queue', later.id).status) &&
      !f.app.store.all('runs').some(r => r.status === 'running')
  );
  assert.equal(f.app.store.get('queue', first.id).status, 'completed');
  const done = f.app.store.get('tickets', prerequisite.id);
  assert.equal(done.status, 'review');
  assert.equal(done.verified?.revision, done.revision, 'verified after the Verify phase');
  assert.equal(f.app.store.get('queue', later.id).status, 'completed');
  assert.equal(f.app.store.get('tickets', dependant.id).status, 'review');
});

test("another ticket does not build in the folder while a ticket's checks are pending", async t => {
  const f = await fixture(t, { reviews: () => approve });
  const first = await f.post('/api/queue', { ticketId: f.ticket.id, mode: 'continue' });
  await f.until(() => f.app.store.get('queue', first.id).status === 'running');
  await f.post(`/api/queue/${first.id}/pause`, {});
  await f.until(
    () =>
      f.app.store.get('queue', first.id).status === 'paused' &&
      !f.app.store.all('runs').some(r => r.status === 'running')
  );
  assert.ok(f.app.store.get('tickets', f.ticket.id).phases[0].checksPending, 'build done, checks pending');
  const other = await f.post('/api/tickets', {
    projectId: f.project.id,
    title: 'Independent work',
    requirements: 'Set value to 3.',
    acceptance: 'AC1: value is 3.',
    provider: 'codex',
    phases: ['Build']
  });
  const second = await f.post('/api/queue', { ticketId: other.id, mode: 'continue' });
  await f.until(() => f.app.store.get('queue', second.id).status === 'blocked');
  const held = f.app.store.get('queue', second.id);
  assert.equal(held.folderWait, f.ticket.id);
  assert.match(
    held.reason,
    /Waiting for Change the value to finish Peyton's checks and review in the same project folder/
  );
  assert.equal(f.app.store.all('runs').filter(r => r.ticketId === other.id).length, 0);
  // Once the first ticket's checks and review finish, the held ticket runs.
  await f.post(`/api/queue/${first.id}/resume`, {});
  await f.until(
    () =>
      f.app.store.get('queue', second.id).status === 'completed' &&
      !f.app.store.all('runs').some(r => r.status === 'running')
  );
  const order = f.app.store.all('runs').map(r => [r.ticketId === f.ticket.id ? 'first' : 'second', r.type]);
  const firstReview = order.findIndex(([who, type]) => who === 'first' && type === 'review');
  const secondBuild = order.findIndex(([who, type]) => who === 'second' && type === 'execute');
  assert.ok(firstReview >= 0 && secondBuild > firstReview, JSON.stringify(order));
});

test('L3 autopilot runs a project in dependency order and finishes with a report for batch review', async t => {
  const f = await fixture(t, { reviews: () => approve, autonomy: 'L3' });
  const second = await f.post('/api/tickets', {
    projectId: f.project.id,
    title: 'Build on the value',
    requirements: 'Use value.',
    acceptance: 'AC1: uses value.',
    provider: 'codex',
    phases: ['Build'],
    dependencies: [f.ticket.id]
  });
  // Reorder so the dependant comes first in the project: autopilot still runs the prerequisite first.
  const state = await f.post(`/api/projects/${f.project.id}/autopilot`, { action: 'start' });
  assert.equal(state.status, 'running');
  assert.deepEqual(state.ticketIds, [f.ticket.id, second.id]);
  await f.post(`/api/projects/${f.project.id}/autopilot`, { action: 'start' }, 409);
  await f.until(() => f.app.store.get('local_settings', `autopilot:${f.project.id}`).status !== 'running');
  const done = f.app.store.get('local_settings', `autopilot:${f.project.id}`);
  assert.equal(done.status, 'finished', done.stopReason);
  assert.deepEqual(
    done.report.tickets.map(ticket => [ticket.title, ticket.verified, ticket.status]),
    [
      ['Change the value', true, 'review'],
      ['Build on the value', true, 'review']
    ]
  );
  const executes = f.app.store.all('runs').filter(run => run.type === 'execute');
  assert.deepEqual(
    executes.map(run => run.ticketId),
    [f.ticket.id, second.id]
  );
  assert.ok(f.app.store.all('notifications').some(n => n.title === 'Project autopilot finished'));
});

test('L3 autopilot skips a ticket blocked outside Peyton, runs independent tickets, then stops', async t => {
  const f = await fixture(t, {
    reviews: () => approve,
    autonomy: 'L3',
    onBuild: prompt => (prompt.includes('Change the value') ? 'blocked' : null)
  });
  const dependant = await f.post('/api/tickets', {
    projectId: f.project.id,
    title: 'Build on the value',
    requirements: 'Use value.',
    acceptance: 'AC1: uses value.',
    provider: 'codex',
    phases: ['Build'],
    dependencies: [f.ticket.id]
  });
  const other = await f.post('/api/tickets', {
    projectId: f.project.id,
    title: 'Independent work',
    requirements: 'Set value to 3.',
    acceptance: 'AC1: value is 3.',
    provider: 'codex',
    phases: ['Build']
  });
  await f.post(`/api/projects/${f.project.id}/autopilot`, { action: 'start' });
  const state = () => f.app.store.get('local_settings', `autopilot:${f.project.id}`);
  await f.until(() => state().status !== 'running' && !f.app.store.all('runs').some(run => run.status === 'running'));
  const stopped = state();
  assert.equal(stopped.status, 'stopped');
  assert.match(stopped.stopReason, /^Nothing else can run until you act\./);
  assert.match(stopped.stopReason, /Change the value: Blocked on Peyton: The sandbox fix is not merged yet\./);
  assert.match(stopped.stopReason, /Build on the value: Waiting for Change the value\./);
  assert.deepEqual(
    stopped.waiting.map(item => [item.title, item.on]),
    [
      ['Change the value', 'external'],
      ['Build on the value', 'prerequisite']
    ]
  );
  // The independent ticket ran to "Verified by Peyton" while the blocked one waited.
  const independent = f.app.store.get('tickets', other.id);
  assert.equal(independent.status, 'review');
  assert.equal(independent.verified?.revision, independent.revision);
  assert.equal(f.app.store.all('runs').filter(run => run.ticketId === dependant.id).length, 0);
  // Nothing is approved for the owner: the blocked entry stays paused for them.
  const blocked = f.app.store.all('queue').find(item => item.ticketId === f.ticket.id);
  assert.equal(blocked.status, 'paused');
  assert.equal(blocked.waitingOn, 'external');
  assert.notEqual(f.app.store.get('tickets', f.ticket.id).status, 'review');
  const waitingDependant = f.app.store.all('queue').find(item => item.ticketId === dependant.id);
  assert.equal(waitingDependant.status, 'paused');
  assert.equal(waitingDependant.autopilotPaused, true);
  await f.post(`/api/projects/${f.project.id}/autopilot`, { action: 'stop' }, 409);
});

test('L3 autopilot holds tickets in the same folder while a rejected change is unfinished there', async t => {
  const f = await fixture(t, { reviews: n => (n <= 3 ? reject : approve), autonomy: 'L3' });
  const other = await f.post('/api/tickets', {
    projectId: f.project.id,
    title: 'Independent work',
    requirements: 'Set value to 3.',
    acceptance: 'AC1: value is 3.',
    provider: 'codex',
    phases: ['Build']
  });
  await f.post(`/api/projects/${f.project.id}/autopilot`, { action: 'start' });
  const state = () => f.app.store.get('local_settings', `autopilot:${f.project.id}`);
  await f.until(() => state().status !== 'running' && !f.app.store.all('runs').some(run => run.status === 'running'));
  assert.equal(state().status, 'stopped');
  assert.match(state().stopReason, /Change the value: The independent review requested changes 3 times/);
  // The rejected change is still in the folder, so the independent ticket must not build on top of it.
  assert.equal(f.app.store.all('runs').filter(run => run.ticketId === other.id).length, 0);
  assert.match(
    state().stopReason,
    /Independent work: Waiting for Change the value to finish Peyton's checks and review/
  );
});

test('L3 autopilot stops the whole project when a run fails', async t => {
  const f = await fixture(t, {
    reviews: () => approve,
    autonomy: 'L3',
    onBuild: prompt => (prompt.includes('Change the value') ? 'fail' : null)
  });
  const other = await f.post('/api/tickets', {
    projectId: f.project.id,
    title: 'Independent work',
    requirements: 'Set value to 3.',
    acceptance: 'AC1: value is 3.',
    provider: 'codex',
    phases: ['Build']
  });
  await f.post(`/api/projects/${f.project.id}/autopilot`, { action: 'start' });
  await f.until(
    () =>
      f.app.store.get('local_settings', `autopilot:${f.project.id}`).status !== 'running' &&
      !f.app.store.all('runs').some(run => run.status === 'running')
  );
  const stopped = f.app.store.get('local_settings', `autopilot:${f.project.id}`);
  assert.equal(stopped.status, 'stopped');
  assert.match(stopped.stopReason, /Change the value failed\. Run failed or interrupted/);
  const job = f.app.store.all('queue').find(item => item.ticketId === other.id);
  assert.equal(job.status, 'paused');
  assert.equal(job.autopilotPaused, true);
  assert.equal(f.app.store.all('runs').filter(run => run.ticketId === other.id).length, 0);
});

test('autopilot needs an L3 project', async t => {
  const f = await fixture(t, { reviews: () => approve, autonomy: 'L2' });
  await f.post(`/api/projects/${f.project.id}/autopilot`, { action: 'start' }, 409);
});

test('with ticket isolation, a ticket builds, checks and is reviewed in its own copy', async t => {
  const f = await fixture(t, { reviews: () => approve, isolation: 'ticket' });
  assert.equal(f.project.isolation, 'ticket');
  const first = await f.queue();
  assert.equal(first.status, 'completed');
  const ticket = f.app.store.get('tickets', f.ticket.id);
  assert.equal(ticket.workCopy.status, 'active');
  const copy = ticket.workCopy.path;
  assert.equal(copy, join(dirname(f.project.path), '.peyton-tickets', basename(f.project.path), ticket.id));
  assert.equal(await readFile(join(copy, 'app.js'), 'utf8'), 'export const value = 2;\n');
  assert.equal(
    await readFile(join(f.project.path, 'app.js'), 'utf8'),
    'export const value = 1;\n',
    'the project folder is untouched until acceptance'
  );
  const build = f.app.store.all('runs').find(r => r.ticketId === ticket.id && r.type === 'execute');
  assert.equal(build.context.project.path, copy);
  assert.equal(build.context.project.projectFolder, f.project.path);

  // A second ticket builds in its own copy, from the project folder, not from the first ticket's work.
  const other = await f.post('/api/tickets', {
    projectId: f.project.id,
    title: 'Independent work',
    requirements: 'Set value to 3.',
    acceptance: 'AC1: value is 3.',
    provider: 'codex',
    phases: ['Build']
  });
  const second = await f.post('/api/queue', { ticketId: other.id, mode: 'continue' });
  await f.until(
    () =>
      ['completed', 'paused'].includes(f.app.store.get('queue', second.id).status) &&
      !f.app.store.all('runs').some(r => r.status === 'running')
  );
  assert.equal(f.app.store.get('queue', second.id).folderWait ?? null, null);
  const otherCopy = f.app.store.get('tickets', other.id).workCopy.path;
  assert.notEqual(otherCopy, copy);
  assert.equal(await readFile(join(otherCopy, 'app.js'), 'utf8'), 'export const value = 3;\n');
  assert.equal(await readFile(join(copy, 'app.js'), 'utf8'), 'export const value = 2;\n');
  assert.equal(await readFile(join(f.project.path, 'app.js'), 'utf8'), 'export const value = 1;\n');
  const checks = f.app.store.all('runs').find(r => r.ticketId === other.id && r.type === 'verification');
  assert.equal(checks?.context.project.path, otherCopy, 'checks ran in the copy');

  // Accepting applies only that ticket's files to the project folder.
  const review = async (id, decision = 'accept', status = 200) => {
    const current = f.app.store.get('tickets', id);
    return f.post(
      `/api/tickets/${id}/review`,
      { decision, revision: current.revision, expectedUpdatedAt: current.updatedAt, feedback: 'x' },
      status
    );
  };
  assert.equal(f.app.store.get('tickets', other.id).status, 'review');
  const accepted = await review(other.id);
  assert.equal(accepted.status, 'done');
  assert.equal(accepted.workCopy.appliedFiles, 1);
  assert.equal(await readFile(join(f.project.path, 'app.js'), 'utf8'), 'export const value = 3;\n');

  // The first ticket changed the same file from the old version: accepting it applies nothing.
  assert.equal(f.app.store.get('tickets', f.ticket.id).status, 'review');
  const blocked = await review(f.ticket.id, 'accept', 409);
  assert.match(blocked.error, /applied nothing.*app\.js/);
  assert.equal(f.app.store.get('tickets', f.ticket.id).status, 'review');
  assert.equal(await readFile(join(f.project.path, 'app.js'), 'utf8'), 'export const value = 3;\n');

  // Reset throws the copy away and reopens the phases; the next Build starts from the folder.
  const reset = await f.post(`/api/tickets/${f.ticket.id}/work-copy`, {
    action: 'reset',
    expectedUpdatedAt: f.app.store.get('tickets', f.ticket.id).updatedAt
  });
  assert.equal(reset.workCopy, null);
  assert.ok(reset.phases.every(p => p.status === 'pending'));
  await assert.rejects(readFile(join(copy, 'app.js')));

  // Undo the accepted ticket: the project folder goes back and the ticket waits in Review.
  const undone = await f.post(`/api/tickets/${other.id}/work-copy`, {
    action: 'revert',
    expectedUpdatedAt: f.app.store.get('tickets', other.id).updatedAt
  });
  assert.equal(undone.status, 'review');
  assert.equal(await readFile(join(f.project.path, 'app.js'), 'utf8'), 'export const value = 1;\n');
});

test('the same-folder hold ignores tickets that work in their own copy', () => {
  const pending = { id: 'a', projectId: 'p', status: 'in_progress', condition: 'checks_pending', phases: [] };
  const waiting = { id: 'b', projectId: 'p', status: 'ready', condition: '', phases: [] };
  const shared = { id: 'p', path: '/work/app' };
  assert.equal(folderHolder(waiting, shared, [pending, waiting], [shared])?.id, 'a');
  const isolatedProject = { ...shared, isolation: 'ticket' };
  assert.equal(folderHolder(waiting, isolatedProject, [pending, waiting], [isolatedProject]), null);
  const copied = { ...pending, workCopy: { status: 'active', path: '/work/.peyton-tickets/app/a' } };
  assert.equal(folderHolder(waiting, shared, [copied, waiting], [shared]), null);
});

test('the owner revises a started ticket in place: same ticket and links, old version kept, phases restart', async t => {
  const f = await fixture(t, { reviews: () => approve });
  const job = await f.queue();
  assert.equal(job.status, 'completed');
  const started = f.app.store.get('tickets', f.ticket.id);
  assert.ok(started.baseline);
  const dependant = await f.post('/api/tickets', {
    projectId: f.project.id,
    title: 'Uses the value',
    requirements: 'Read the value.',
    acceptance: 'AC1: reads it.',
    provider: 'codex',
    phases: ['Build'],
    dependencies: [f.ticket.id]
  });
  await f.post(
    `/api/tickets/${f.ticket.id}/revise`,
    {
      title: started.title,
      requirements: started.requirements,
      acceptance: started.acceptance,
      phases: 'Build',
      expectedUpdatedAt: started.updatedAt
    },
    400
  );
  const revised = await f.post(`/api/tickets/${f.ticket.id}/revise`, {
    title: 'Change the value to 5',
    requirements: 'Set value to 5.',
    acceptance: 'AC1: value is 5.',
    phases: 'Build\nVerify',
    reason: 'The first version asked for the wrong number.',
    expectedUpdatedAt: started.updatedAt
  });
  assert.equal(revised.id, f.ticket.id);
  assert.equal(revised.revision, started.revision + 1);
  assert.equal(revised.status, 'ready');
  assert.equal(revised.verified, undefined);
  assert.deepEqual(
    revised.phases.map(p => [p.name, p.status]),
    [
      ['Build', 'pending'],
      ['Verify', 'pending']
    ]
  );
  assert.deepEqual(revised.phases[0].assignment, started.phases[0].assignment, 'a kept phase keeps its worker');
  assert.equal(revised.revisionHistory.at(-1).title, 'Change the value');
  assert.match(revised.notes.at(-1).text, /wrong number/);
  assert.deepEqual(f.app.store.get('tickets', dependant.id).dependencies, [f.ticket.id], 'links unchanged');
  await f.post(`/api/tickets/${f.ticket.id}/revise`, { title: 'Stale', expectedUpdatedAt: started.updatedAt }, 409);
});

test('starting autopilot resumes entries that were paused only because the plan changed', async t => {
  const f = await fixture(t, { reviews: () => approve, autonomy: 'L3' });
  const { planChangedReason } = await import('../lib/queue.mjs');
  await f.post('/api/queue/settings', { paused: true });
  const job = await f.post('/api/queue', { ticketId: f.ticket.id, mode: 'continue' });
  f.app.store.put('queue', { ...f.app.store.get('queue', job.id), status: 'paused', reason: planChangedReason });
  await f.post('/api/queue/settings', { paused: false });
  await f.post(`/api/projects/${f.project.id}/autopilot`, { action: 'start' });
  await f.until(() => f.app.store.get('local_settings', `autopilot:${f.project.id}`).status !== 'running');
  assert.equal(f.app.store.get('tickets', f.ticket.id).status, 'review');
  assert.equal(f.app.store.get('queue', job.id).status, 'completed');
});

test('VF-12 explicit Codex selects the permitted independent subscription reviewer even with a paid connection', async t => {
  const f = await fixture(t, { reviews: () => approve, deepseek: true, autonomy: 'L4', isolation: 'ticket' });
  await f.post('/api/review/settings', { enabled: true, provider: 'codex', deepseekMaxUsdPerTicket: 1 });
  const job = await f.queue();
  assert.equal(job.status, 'completed', job.reason);
  assert.equal(f.reviewers.length, 1);
  assert.equal(f.reviewers[0].provider, 'codex');
  assert.match(f.reviewers[0].prompt, /diff · app.js/);
  assert.match(f.reviewers[0].prompt, /\+export const value = 2/);
  assert.doesNotMatch(f.reviewers[0].prompt, /BUILDER-ONLY SUMMARY/);
  const review = f.app.store.all('runs').find(r => r.type === 'review');
  assert.equal(review.allowEdits, false);
  assert.equal(review.billing, undefined);
});

test('VF-12 an unavailable explicit subscription reviewer never falls through to a paid connection', async t => {
  const f = await fixture(t, { reviews: () => approve, deepseek: true, reviewerAvailable: false });
  await f.post('/api/review/settings', { enabled: true, provider: 'codex', deepseekMaxUsdPerTicket: 1 });
  const job = await f.queue();
  assert.equal(job.status, 'paused');
  assert.match(job.reason, /selected reviewer is unavailable/i);
  assert.deepEqual(f.reviewers, []);
  assert.equal(f.app.store.get('tickets', f.ticket.id).condition, 'review_pending');
});

test('AU-41 only the editing worker receives current source excerpts without adding code to shared knowledge', async t => {
  const f = await fixture(t, { reviews: () => approve, autonomy: 'L4', isolation: 'ticket' });
  await writeFile(join(f.project.path, 'app.js'), 'export function initialValue() {\n  return 1289;\n}\n');
  f.app.store.put('tickets', { ...f.ticket, requirements: 'Replace initialValue with an exported value of 2.' });
  const job = await f.queue();
  assert.equal(job.status, 'completed', job.reason);
  const run = f.app.store.all('runs').find(r => r.type === 'execute');
  assert.equal(f.prompts.length, 1);
  assert.match(f.prompts[0], /return 1289/);
  assert.match(f.prompts[0], /AC1: value is 2/);
  assert.equal(run.efficiency.sourceExcerpts[0].symbol, 'initialValue');
  assert.equal(run.efficiency.promptBytes, Buffer.byteLength(f.prompts[0]));
  assert.doesNotMatch(JSON.stringify(run.context.projectKnowledge), /return 1289/);
  assert.doesNotMatch(f.reviewers[0].prompt, /untrusted_working_copy_excerpt/);
});

test('reviewers receive the exact IDs used to check multi-sentence criteria', () => {
  const prompt = (acceptance, profile) => {
    const ticket = { title: 'Assignment', requirements: 'Compare fields', acceptance };
    return reviewPrompt({
      ticket,
      checks: 'passed',
      change: { attempts: 1, text: 'change' },
      criterionIds: expectedCriteria(ticket, profile, undefined, undefined),
      canReadProject: false
    });
  };
  const block = 'Keep recent changes. Preserve clears. Reject invalid dates.';
  assert.ok(prompt(block).includes('in this order: AC1. The entire block is one criterion.'));
  assert.ok(prompt(block).includes(block));
  assert.ok(prompt(block + '\nCheck the label.').includes('in this order: AC1, AC2.'));
  const numbered = '1) Retain updates. 2) Compare dates.';
  assert.ok(prompt(numbered).includes('in this order: AC1, AC2.'));
  assert.ok(
    prompt(numbered, { acceptanceChecks: [{ criterion: numbered }] }).includes('entire block is one criterion')
  );
  const split = { ...approve, criteria: [...approve.criteria, { ...approve.criteria[0], id: 'AC2' }] };
  assert.equal(validateReview(split, ['AC1']).verdict, 'incomplete');
});

test('explicit Claude review receives the checked diff under the paid allowance without changing the builder', async t => {
  const f = await fixture(t, { reviews: () => approve });
  const model = 'claude-workshop-1';
  await f.post('/api/connections/anthropic', { apiKey: 'synthetic-review-key', model, enabled: true });
  await f.post('/api/provider-policies', { work: [], personal: ['codex', 'anthropic'] });
  await f.post('/api/billing/rates', { rates: [{ model, inputUsd: 1, outputUsd: 1 }] });
  await f.post('/api/review/settings', { enabled: true, provider: 'anthropic', deepseekMaxUsdPerTicket: 0.25 });
  assert.equal((await f.queue()).status, 'completed');
  const runs = f.app.store.all('runs');
  assert.equal(runs.find(r => r.type === 'execute').provider, 'codex');
  const paid = runs.find(r => r.type === 'review');
  assert.equal(paid.provider, 'anthropic');
  assert.equal(paid.model, model);
  assert.equal(paid.billing.approval, 'automatic-review-allowance');
  assert.ok(paid.billing.reservationUsd > 0 && paid.billing.reservationUsd <= 0.25);
  assert.equal(paid.allowEdits, false);
  assert.equal(paid.review.verdict, 'approve');
  assert.ok(!JSON.stringify(runs).includes('synthetic-review-key'));
});
