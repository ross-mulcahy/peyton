import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createApp } from '../server.mjs';
import { createStore } from '../lib/store.mjs';
import { temporaryWorkspace } from './temporary-workspace.mjs';
import { assessment } from './decision-helpers.mjs';
import { decisionSignature } from '../lib/decision-review.mjs';
const done = {
  outcome: 'completed',
  summary: 'Produced a reviewed document.',
  deliverables: ['Document'],
  questions: []
};
async function fixture(t, worker = async ({ run }) => (run.type === 'decision' ? assessment() : done), extra = {}) {
  const { dir, cleanup } = await temporaryWorkspace(t, 'peyton-decisions-');
  const app = createApp({
    dataDir: dir,
    connectionOptions: { env: {} },
    checkCodex: async () => ({ available: true }),
    workers: { codex: worker, deepseek: worker },
    ...extra
  });
  cleanup.defer(() => app.close());
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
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
  const project = (
    await request('/api/projects', { name: 'Decision test', workspace: 'personal', brief: 'A useful small document' })
  ).data;
  const ticket = (
    await request('/api/tickets', {
      projectId: project.id,
      title: 'Write a guide',
      requirements: 'Produce a document.',
      acceptance: 'A verified guide.',
      provider: 'codex',
      phases: ['Write', 'Verify']
    })
  ).data;
  const get = () => app.store.get('tickets', ticket.id);
  const until = async predicate => {
    for (let i = 0; i < 400; i++) {
      const ticket = get();
      if (predicate(ticket)) return ticket;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    throw Error('Expected review state did not arrive');
  };
  const ready = () => until(ticket => ticket.decisionReviews?.at(-1)?.status === 'ready');
  const note = text => request(`/api/tickets/${ticket.id}/notes`, { text });
  const resolve = (review, resolution = 'approve') =>
    request(`/api/tickets/${ticket.id}/decision-reviews/${review.id}/resolve`, { resolution });
  const execute = async () => {
    const started = await request('/api/runs', { type: 'execute', ticketId: ticket.id });
    assert.equal(started.status, 200, JSON.stringify(started.data));
    await until(() => app.store.get('runs', started.data.id).status !== 'running');
    return app.store.get('runs', started.data.id);
  };
  return { app, dir, request, project, ticket, get, until, ready, note, resolve, execute };
}
test('first attempted execution freezes all definition fields and planning, including failed attempts', async t => {
  const f = await fixture(t, async () => {
    throw Error('Provider failed');
  });
  assert.equal((await f.request(`/api/tickets/${f.ticket.id}`, { priority: 'high' }, 'PATCH')).status, 200);
  await f.execute();
  const frozen = f.get();
  assert.equal(frozen.baseline.priority, 'high');
  assert.equal(frozen.baseline.requirements, f.ticket.requirements);
  for (const patch of [
    { title: 'Overwrite' },
    { requirements: 'Changed' },
    { acceptance: 'Changed' },
    { phases: ['Different'] },
    { provider: 'deepseek' },
    { priority: 'low' },
    { status: 'done' }
  ])
    assert.equal((await f.request(`/api/tickets/${f.ticket.id}`, patch, 'PATCH')).status, 409);
  assert.equal(
    (await f.request(`/api/tickets/${f.ticket.id}/planning`, { dependencies: [f.ticket.id], assignments: [] })).status,
    409
  );
  assert.deepEqual(f.get().baseline, frozen.baseline);
});
test('answer and correction trigger separate readonly assessments, preserve history, and require approval before execution', async t => {
  let executions = 0,
    reviews = 0;
  const f = await fixture(t, async ({ run, prompt }) => {
    if (run.type === 'decision') {
      reviews++;
      assert.equal(run.allowEdits, false);
      assert.match(prompt, /assessment only/);
      return assessment({ action: 'resume' });
    }
    executions++;
    return executions === 1 ? { ...done, outcome: 'needs_input', questions: ['Which audience?'] } : done;
  });
  await f.execute();
  const question = f.get().questions[0];
  await f.request('/api/queue/settings', { paused: true });
  await f.request(`/api/tickets/${f.ticket.id}/questions/${question.id}`, { answer: 'Beginners' });
  let current = await f.ready(),
    review = current.decisionReviews.at(-1);
  assert.equal(current.phases[0].status, 'pending');
  assert.equal(executions, 1);
  assert.equal((await f.request('/api/runs', { type: 'execute', ticketId: current.id })).status, 409);
  assert.equal((await f.resolve(review)).status, 200);
  await f.request(`/api/tickets/${current.id}/questions/${question.id}`, {
    answer: 'Experts',
    expectedAnswer: 'Beginners'
  });
  current = await f.ready();
  review = current.decisionReviews.at(-1);
  assert.equal(current.changeLog[1].previousText, 'Beginners');
  assert.equal(current.changeLog[0].text, 'Beginners');
  assert.equal(current.questions[0].answer, 'Experts');
  assert.equal(
    (
      await f.request(`/api/tickets/${current.id}/questions/${question.id}`, {
        answer: 'Stale',
        expectedAnswer: 'Beginners'
      })
    ).status,
    409
  );
  assert.equal((await f.resolve(review)).status, 200);
  assert.equal(reviews, 2);
  assert.equal(executions, 1);
  assert.equal(f.app.store.all('queue').length, 1);
  await f.request('/api/queue/settings', { paused: false });
  await f.until(t => t.status === 'review');
  assert.equal(executions, 3);
  assert.equal(f.get().revision, 1);
  assert.equal(f.app.store.all('queue')[0].status, 'completed');
});
test('approved revisions preserve baseline and evidence; follow-up drafts create linked Inbox tickets only once', async t => {
  let proposal = assessment({
    action: 'revise',
    revision: {
      title: 'Revised guide',
      requirements: 'Include expert examples.',
      acceptance: 'Examples verified.',
      phases: ['Rewrite', 'Inspect']
    }
  });
  const f = await fixture(t, async ({ run }) => (run.type === 'decision' ? proposal : done));
  await f.execute();
  const before = f.get();
  await f.note('Add expert examples.');
  let current = await f.ready(),
    review = current.decisionReviews.at(-1);
  assert.equal(current.title, before.title);
  assert.equal(current.phases[0].status, 'completed');
  assert.equal((await f.resolve(review)).status, 200);
  current = f.get();
  assert.equal(current.revision, 2);
  assert.deepEqual(current.baseline, before.baseline);
  assert.equal(current.revisionHistory[0].phases[0].status, 'completed');
  assert.ok(current.phases.every(phase => phase.status === 'pending'));
  assert.equal(current.title, 'Revised guide');
  proposal = assessment({
    action: 'follow_up',
    tickets: [
      {
        title: 'Translate guide',
        requirements: 'Translate approved text.',
        acceptance: 'Translation reviewed.',
        phases: ['Translate', 'Verify']
      }
    ]
  });
  await f.note('Translation is separate work.');
  current = await f.ready();
  review = current.decisionReviews.at(-1);
  assert.equal(f.app.store.all('tickets').length, 1);
  assert.equal((await f.resolve(review)).status, 200);
  const followUp = f.app.store.all('tickets').find(ticket => ticket.id !== current.id);
  assert.equal(followUp.projectId, current.projectId);
  assert.equal(followUp.originTicketId, current.id);
  assert.equal(followUp.status, 'inbox');
  assert.equal((await f.resolve(review)).status, 409);
  assert.equal(f.app.store.all('tickets').length, 2);
});
test('approving a revision re-queues the paused queue entry and wakes an autopilot that was waiting on it', async t => {
  let executions = 0;
  const f = await fixture(t, async ({ run }) => {
    if (run.type === 'decision')
      return assessment({
        action: 'revise',
        revision: {
          title: 'Revised guide',
          requirements: 'Produce a shorter document.',
          acceptance: 'A verified short guide.',
          phases: ['Write', 'Verify']
        }
      });
    executions++;
    return executions === 1 ? { ...done, outcome: 'needs_input', questions: ['How long?'] } : done;
  });
  f.app.store.put('projects', { ...f.app.store.get('projects', f.project.id), autonomy: 'L3' });
  assert.equal((await f.request('/api/queue', { ticketId: f.ticket.id, mode: 'continue' })).status, 200);
  const job = () => f.app.store.all('queue')[0];
  await f.until(t => t.questions.length === 1 && job().status === 'paused');
  await f.request(`/api/tickets/${f.ticket.id}/questions/${f.get().questions[0].id}`, { answer: 'Short.' });
  const review = (await f.ready()).decisionReviews.at(-1);
  assert.equal(job().status, 'paused');
  // Autopilot stopped earlier because this ticket needed the owner.
  f.app.store.put('local_settings', {
    id: `autopilot:${f.project.id}`,
    projectId: f.project.id,
    runId: 'earlier',
    status: 'stopped',
    stopKind: 'waiting',
    stopReason: 'Nothing else can run until you act.',
    startedAt: new Date().toISOString(),
    limits: { maxMinutes: 60, maxTokens: 100000 },
    ticketIds: [f.ticket.id],
    waiting: [{ ticketId: f.ticket.id, title: 'Write a guide', on: 'owner', reason: job().reason }]
  });
  const applied = await f.resolve(review);
  assert.equal(applied.status, 200, JSON.stringify(applied.data));
  assert.equal(applied.data.decisionReviews.at(-1).continuationQueueId, job().id);
  assert.equal(f.app.store.all('queue').length, 1);
  assert.notEqual(job().status, 'paused');
  assert.equal(job().reason, '');
  assert.equal(job().waitingOn, null);
  assert.equal(f.app.store.get('local_settings', `autopilot:${f.project.id}`).runId, 'earlier');
  const finished = await f.until(t => t.status === 'review');
  assert.equal(finished.revision, 2);
  assert.equal(finished.title, 'Revised guide');
  assert.equal(executions, 3);
  await f.until(() => f.app.store.get('local_settings', `autopilot:${f.project.id}`).status === 'finished');
});
test('approved Resume continues a directly run Verify with the saved answer, without repeating automatic checks', async t => {
  let executions = 0,
    checks = 0;
  const f = await fixture(
    t,
    async ({ run, prompt }) => {
      if (run.type === 'decision') return assessment({ action: 'resume' });
      executions++;
      if (executions === 1) return { ...done, outcome: 'needs_input', questions: ['Does build 11 open correctly?'] };
      assert.match(prompt, /yes, build 11 opens correctly/);
      return done;
    },
    {
      verificationOptions: {
        commandImpl: async () => {
          checks++;
          throw Error('Do not repeat checks before resuming the verifier');
        }
      }
    }
  );
  let ticket = f.get();
  ticket.phases = [ticket.phases[1]];
  f.app.store.put('tickets', ticket);
  await f.request(
    `/api/projects/${f.project.id}`,
    {
      name: f.project.name,
      path: f.dir,
      folderAccess: 'read-write',
      testProfile: {
        version: 1,
        autoVerify: true,
        commands: [{ name: 'Existing checks', kind: 'test', argv: ['/usr/bin/true'] }]
      }
    },
    'PATCH'
  );
  await f.execute();
  let q = f.get().questions[0];
  await f.request(`/api/tickets/${ticket.id}/questions/${q.id}`, { answer: 'yes, build 11 opens correctly' });
  let review = (await f.ready()).decisionReviews.at(-1);
  assert.equal(executions, 1);
  const approved = await f.resolve(review);
  assert.equal(approved.status, 200);
  assert.ok(approved.data.decisionReviews.at(-1).continuationQueueId);
  await f.until(t => t.status === 'review');
  assert.equal(executions, 2);
  assert.equal(checks, 0);
  assert.equal((await f.resolve(review)).status, 409);
  assert.equal(f.app.store.all('queue').length, 1);
  assert.equal(f.app.store.all('queue')[0].mode, 'continue');
});
test('Resume reuses the active queue, preserves restrictions, and requires fresh paid approval', async t => {
  let executions = 0;
  const f = await fixture(t, async ({ run }) => {
    if (run.type === 'decision') return assessment({ action: 'resume' });
    executions++;
    return done;
  });
  let ticket = f.get();
  ticket.phases[0].assignment = { provider: 'deepseek', model: 'resume-paid', effort: 'low' };
  f.app.store.put('tickets', ticket);
  await f.request('/api/connections/deepseek', { apiKey: 'fake-test-only', model: 'resume-paid' });
  await f.request('/api/billing/rates', { rates: [{ model: 'resume-paid', inputUsd: 1, outputUsd: 1 }] });
  await f.request(`/api/tickets/${ticket.id}/budget`, { budgetUsd: 1 });
  await f.request('/api/queue/settings', { paused: true });
  const job = (
    await f.request('/api/queue', { ticketId: ticket.id, provider: 'codex', mode: 'one', accessMode: 'read-only' })
  ).data;
  f.app.store.put('queue', {
    ...f.app.store.get('queue', job.id),
    status: 'awaiting_approval',
    approval: { phaseId: ticket.phases[0].id, maxUsd: 1 }
  });
  await f.note('Continue with the saved phase assignment.');
  const review = (await f.ready()).decisionReviews.at(-1);
  assert.equal((await f.resolve(review)).status, 200);
  const resumed = f.app.store.get('queue', job.id);
  assert.equal(f.app.store.all('queue').length, 1);
  assert.equal(resumed.mode, 'one');
  assert.equal(resumed.accessMode, 'read-only');
  assert.equal(resumed.first.provider, 'deepseek');
  assert.equal(resumed.approval, null);
  assert.equal(executions, 0);
  await f.request('/api/queue/settings', { paused: false });
  await f.until(() => f.app.store.get('queue', job.id).status === 'awaiting_approval');
  assert.equal(executions, 0);
});
test('Resume retains dependency, provider and manual-phase gates and never accepts final deliverables', async t => {
  for (const gate of ['dependency', 'provider', 'manual', 'complete'])
    await t.test(gate, async t => {
      let executions = 0;
      const f = await fixture(t, async ({ run }) => {
        if (run.type === 'decision') return assessment({ action: 'resume' });
        executions++;
        return done;
      });
      let ticket = f.get();
      if (gate === 'dependency') {
        const dep = (
          await f.request('/api/tickets', {
            projectId: f.project.id,
            title: 'Prerequisite',
            requirements: 'Prior work',
            acceptance: 'Accepted',
            provider: 'codex'
          })
        ).data;
        ticket.dependencies = [dep.id];
      }
      if (gate === 'manual') ticket.phases[0].assignment = { provider: 'manual' };
      if (gate === 'complete')
        ticket.phases.forEach(p => {
          p.status = 'completed';
          p.evidence = 'Recorded evidence';
        });
      f.app.store.put('tickets', ticket);
      await f.note('Continue approved work.');
      const review = (await f.ready()).decisionReviews.at(-1);
      if (gate === 'provider') await f.request('/api/provider-policies', { work: [], personal: [] });
      assert.equal((await f.resolve(review)).status, 200);
      if (gate === 'complete') {
        assert.equal(f.get().status, 'review');
        assert.equal(f.app.store.all('queue').length, 0);
      } else {
        await f.until(() => ['paused', 'blocked'].includes(f.app.store.all('queue')[0]?.status));
        const job = f.app.store.all('queue')[0];
        assert.match(
          job.reason,
          gate === 'dependency' ? /prerequisite/ : gate === 'manual' ? /manual/ : /provider|permitted|disabled|allowed/i
        );
      }
      assert.equal(executions, 0);
      assert.notEqual(f.get().status, 'done');
    });
});
test('queue capacity failure rolls back Resume approval so it can be safely retried', async t => {
  const f = await fixture(t, async ({ run }) => (run.type === 'decision' ? assessment({ action: 'resume' }) : done));
  await f.request('/api/queue/settings', { paused: true });
  await f.note('Continue.');
  const review = (await f.ready()).decisionReviews.at(-1);
  for (let i = 0; i < 100; i++)
    f.app.store.put('queue', { id: `fixture-${i}`, ticketId: `other-${i}`, status: 'paused' });
  assert.equal((await f.resolve(review)).status, 400);
  assert.equal(f.get().decisionReviews.at(-1).status, 'ready');
  assert.equal(f.app.store.all('queue').length, 100);
  f.app.store.put('queue', { id: 'fixture-0', ticketId: 'other-0', status: 'cancelled' });
  assert.equal((await f.resolve(review)).status, 200);
  assert.equal(f.app.store.all('queue').length, 101);
});
test('saving during execution waits for idle; newer decisions supersede an in-flight assessment', async t => {
  let releaseExecution,
    releaseReview,
    reviewCalls = 0;
  const f = await fixture(t, async ({ run }) => {
    if (run.type === 'execute')
      return new Promise(resolve => {
        releaseExecution = () => resolve(done);
      });
    reviewCalls++;
    if (reviewCalls === 1)
      return new Promise(resolve => {
        releaseReview = () => resolve(assessment());
      });
    return assessment();
  });
  const running = await f.request('/api/runs', { type: 'execute', ticketId: f.ticket.id });
  await f.until(() => Boolean(releaseExecution));
  await f.note('Saved while executing.');
  assert.equal(f.get().decisionReviews.at(-1).status, 'pending');
  assert.equal(reviewCalls, 0);
  releaseExecution();
  await f.until(() => Boolean(releaseReview));
  const firstReview = f.get().decisionReviews.at(-1);
  await f.note('A newer decision.');
  releaseReview();
  const current = await f.ready();
  assert.equal(current.decisionReviews.find(review => review.id === firstReview.id).status, 'superseded');
  assert.equal((await f.resolve(firstReview)).status, 409);
  assert.equal(reviewCalls, 2);
  assert.equal(f.app.store.get('runs', running.data.id).status, 'succeeded');
});
test('changed project context invalidates approval and a fresh review is explicit', async t => {
  const f = await fixture(t);
  await f.note('Use simple wording.');
  let current = await f.ready();
  const old = current.decisionReviews.at(-1);
  assert.equal(
    (await f.request(`/api/projects/${f.project.id}`, { name: f.project.name, brief: 'A changed goal' }, 'PATCH'))
      .status,
    200
  );
  assert.equal((await f.resolve(old)).status, 409);
  assert.equal((await f.request(`/api/tickets/${current.id}/decision-reviews/${old.id}/retry`, {})).status, 200);
  current = await f.ready();
  assert.notEqual(current.decisionReviews.at(-1).id, old.id);
  assert.equal((await f.resolve(current.decisionReviews.at(-1))).status, 200);
});
test('DeepSeek-only reviews wait for permission and paid approval; no silent provider switch', async t => {
  let calls = 0;
  const f = await fixture(t, async ({ run }) => {
    calls++;
    assert.equal(run.type, 'decision');
    assert.equal(run.provider, 'deepseek');
    assert.equal(run.allowEdits, false);
    return assessment();
  });
  await f.request('/api/provider-policies', { work: [], personal: ['deepseek'] });
  await f.note('Review using the permitted provider.');
  let current = await f.until(ticket => ticket.decisionReviews?.at(-1)?.status === 'awaiting_provider');
  assert.equal(calls, 0);
  const review = current.decisionReviews.at(-1);
  await f.request('/api/connections/deepseek', { apiKey: 'fake-test-only', model: 'review-test' });
  await f.request('/api/billing/rates', { rates: [{ model: 'review-test', inputUsd: 1, outputUsd: 1 }] });
  await f.request(`/api/tickets/${current.id}/budget`, { budgetUsd: 1 });
  const input = {
    type: 'decision',
    ticketId: current.id,
    decisionReviewId: review.id,
    provider: 'deepseek',
    effort: 'low',
    allowEdits: false
  };
  assert.equal((await f.request('/api/runs', input)).status, 409);
  assert.equal(calls, 0);
  const quote = (await f.request('/api/runs/quote', input)).data;
  assert.equal(
    (
      await f.request('/api/runs', {
        ...input,
        approvePaid: true,
        quoteKey: quote.quoteKey,
        approvedMaxUsd: quote.reservationUsd
      })
    ).status,
    200
  );
  current = await f.ready();
  assert.equal(calls, 1);
  assert.equal((await f.resolve(current.decisionReviews.at(-1))).status, 200);
});
test('failed assessment never retries automatically and dismissal releases its review gate', async t => {
  let calls = 0;
  const f = await fixture(t, async () => {
    calls++;
    throw Error('Provider busy');
  });
  await f.note('A saved decision.');
  const current = await f.until(ticket => ticket.decisionReviews?.at(-1)?.status === 'failed');
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(calls, 1);
  assert.equal((await f.resolve(current.decisionReviews.at(-1), 'dismiss')).status, 200);
  assert.equal(f.get().notes[0].text, 'A saved decision.');
  assert.equal(f.get().decisionReviews.at(-1).status, 'dismissed');
});
test('reopen and final-review recommendations cannot close a ticket or fabricate phase completion', async t => {
  let proposal = assessment({ action: 'ready_for_review' });
  const f = await fixture(t, async ({ run }) => (run.type === 'decision' ? proposal : done));
  await f.execute();
  await f.note('Is it ready?');
  let current = await f.ready();
  assert.equal((await f.resolve(current.decisionReviews.at(-1))).status, 400);
  await f.resolve(current.decisionReviews.at(-1), 'dismiss');
  await f.execute();
  await f.note('All checks completed.');
  current = await f.ready();
  assert.equal((await f.resolve(current.decisionReviews.at(-1))).status, 200);
  assert.equal(f.get().status, 'review');
  proposal = assessment({ action: 'reopen', phaseId: current.phases[0].id });
  await f.note('Found a defect in the first phase.');
  current = await f.ready();
  assert.equal((await f.resolve(current.decisionReviews.at(-1))).status, 200);
  assert.ok(f.get().phases.every(p => p.status === 'pending'));
  assert.equal(f.get().status, 'ready');
});
test('baselines, answer history and decision assessments survive backup restore; invalid review results are rejected', async t => {
  const f = await fixture(t);
  await f.execute();
  await f.note('Preserve this decision.');
  let current = await f.ready();
  await f.resolve(current.decisionReviews.at(-1));
  current = f.get();
  const saved = (await f.request('/api/backups', {})).data;
  const backup = (await f.request(`/api/backups/${saved.id}/download`, undefined, 'GET')).data;
  const bad = structuredClone(backup);
  bad.data.tickets[0].decisionReviews[0].proposal.action = 'auto_close';
  bad.sha256 = createHash('sha256')
    .update(JSON.stringify({ createdAt: bad.createdAt, data: bad.data, files: bad.files }))
    .digest('hex');
  assert.equal((await f.request('/api/backups/preview', { backup: bad })).status, 400);
  const preview = (await f.request('/api/backups/preview', { backup })).data;
  assert.equal((await f.request('/api/backups/restore', { token: preview.token, confirm: true })).status, 200);
  assert.deepEqual(f.get().baseline, current.baseline);
  assert.deepEqual(f.get().changeLog, current.changeLog);
  assert.deepEqual(f.get().decisionReviews, current.decisionReviews);
  assert.equal((await f.request(`/api/tickets/${current.id}`, { title: 'Bypass after restore' }, 'PATCH')).status, 409);
});

test('approved clarification adds linked questions, and replacing a decision preserves the original', async t => {
  const f = await fixture(t, async ({ run }) =>
    run.type === 'decision'
      ? assessment({ action: 'clarify', questions: ['Which format should the guide use?'] })
      : done
  );
  await f.note('Use a short guide.');
  let current = await f.ready(),
    review = current.decisionReviews.at(-1);
  assert.equal(current.questions.length, 0);
  assert.equal((await f.resolve(review)).status, 200);
  current = f.get();
  assert.equal(current.questions[0].runId, review.runId);
  assert.equal(current.condition, 'needs_input');
  const old = current.notes[0];
  assert.equal(
    (
      await f.request(`/api/tickets/${current.id}/notes`, {
        text: 'Use a reference guide instead.',
        supersedes: old.id
      })
    ).status,
    200
  );
  current = await f.ready();
  assert.equal(current.notes[0].text, 'Use a short guide.');
  assert.equal(current.notes[1].supersedes, old.id);
  assert.equal(
    (await f.request(`/api/tickets/${current.id}/notes`, { text: 'Stale replacement', supersedes: old.id })).status,
    400
  );
});
test('answers submitted on the recommendation screen are saved per question and reach the next assessment', async t => {
  let calls = 0,
    nextPrompt = '';
  const f = await fixture(t, async ({ run, prompt }) => {
    if (run.type !== 'decision') return done;
    calls++;
    if (calls === 1)
      return assessment({
        action: 'clarify',
        questions: ['Did you change folder permissions?', 'What appeared on screen?']
      });
    nextPrompt = prompt;
    return assessment();
  });
  await f.note('I could not follow the technical test.');
  const review = (await f.ready()).decisionReviews.at(-1);
  const url = `/api/tickets/${f.ticket.id}/decision-reviews/${review.id}/resolve`;
  assert.equal((await f.request(url, { resolution: 'approve', clarificationAnswers: ['No'] })).status, 400);
  assert.equal(f.get().questions.length, 0);
  assert.equal(f.get().decisionReviews.at(-1).status, 'ready');
  const response = await f.request(url, {
    resolution: 'approve',
    clarificationAnswers: ['No permissions changed.', 'No warning during ordinary use.']
  });
  assert.equal(response.status, 200);
  await f.ready();
  assert.deepEqual(
    f.get().questions.map(q => q.answer),
    ['No permissions changed.', 'No warning during ordinary use.']
  );
  assert.match(nextPrompt, /No permissions changed/);
  assert.match(nextPrompt, /No warning during ordinary use/);
  assert.equal(f.get().changeLog.filter(c => c.kind === 'answer').length, 2);
  assert.equal(
    (await f.request(url, { resolution: 'approve', clarificationAnswers: ['Duplicate', 'Duplicate'] })).status,
    409
  );
  assert.equal(f.get().questions.length, 2);
});
test('legacy single-question review notes become answers instead of disappearing into assessment history', async t => {
  let calls = 0;
  const f = await fixture(t, async ({ run }) =>
    run.type === 'decision'
      ? ++calls === 1
        ? assessment({ action: 'clarify', questions: ['How did you test this?'] })
        : assessment()
      : done
  );
  await f.note('No warning appeared.');
  const review = (await f.ready()).decisionReviews.at(-1);
  assert.equal(
    (
      await f.request(`/api/tickets/${f.ticket.id}/decision-reviews/${review.id}/resolve`, {
        resolution: 'approve',
        feedback: 'I did not change any permissions.'
      })
    ).status,
    200
  );
  await f.ready();
  assert.equal(f.get().questions[0].answer, 'I did not change any permissions.');
  assert.equal(f.get().decisionReviews.find(r => r.id === review.id).feedback, 'I did not change any permissions.');
});
test('general recommendation feedback is visible ticket context and gates automatic continuation for a fresh review', async t => {
  let calls = 0,
    executions = 0,
    nextPrompt = '';
  const f = await fixture(t, async ({ run, prompt }) => {
    if (run.type === 'decision') {
      calls++;
      if (calls === 1) return assessment({ action: 'resume' });
      nextPrompt = prompt;
      return assessment();
    }
    executions++;
    return done;
  });
  await f.note('Continue.');
  const review = (await f.ready()).decisionReviews.at(-1);
  assert.equal(
    (
      await f.request(`/api/tickets/${f.ticket.id}/decision-reviews/${review.id}/resolve`, {
        resolution: 'approve',
        feedback: 'Wait, I need simpler instructions before proceeding.'
      })
    ).status,
    200
  );
  await f.until(ticket => ticket.decisionReviews.at(-1)?.status === 'applied' && calls === 2);
  assert.equal(executions, 0);
  assert.equal(f.get().notes.at(-1).text, 'Wait, I need simpler instructions before proceeding.');
  assert.match(nextPrompt, /simpler instructions/);
  assert.equal(f.app.store.all('queue')[0].status, 'paused');
});
test('restart preserves ticket state when an assessment is interrupted and reconstructs baselines for legacy executions', async t => {
  const { id, now } = await import('../lib/store.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'peyton-restart-review-'));
  let store = createStore(dir);
  const project = store.put('projects', {
    id: id(),
    name: 'Legacy',
    workspace: 'personal',
    brief: '',
    path: '',
    createdAt: now()
  });
  let ticket = store.newTicket(project, {
    title: 'Legacy task',
    requirements: 'Original scope',
    acceptance: 'Observed evidence',
    phases: ['Verify']
  });
  const execution = {
    id: id(),
    ticketId: ticket.id,
    projectId: project.id,
    type: 'execute',
    status: 'succeeded',
    startedAt: now(),
    context: { ticket: structuredClone(ticket) }
  };
  store.put('runs', execution);
  const review = { id: id(), version: 1, status: 'running', runId: id() };
  ticket = { ...ticket, status: 'done', changeVersion: 1, decisionReviews: [review] };
  store.put('tickets', ticket);
  store.put('runs', {
    id: review.runId,
    ticketId: ticket.id,
    projectId: project.id,
    type: 'decision',
    status: 'running'
  });
  store.close();
  store = createStore(dir);
  try {
    const restored = store.get('tickets', ticket.id);
    assert.equal(restored.status, 'done');
    assert.equal(restored.decisionReviews[0].status, 'interrupted');
    assert.equal(restored.baseline.requirements, 'Original scope');
    assert.equal(restored.baseline.sourceRunId, execution.id);
    assert.equal(store.get('runs', review.runId).status, 'interrupted');
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('failed legacy phase formatting recovers saved proposal without a model retry or ticket mutation', async t => {
  const { mkdir, writeFile } = await import('node:fs/promises');
  let reviews = 0;
  const raw = assessment({
    action: 'revise',
    revision: {
      title: 'Revised guide',
      requirements: 'Preserve requirements.',
      acceptance: 'Checked result.',
      phases: [
        'Build the saved-account and reconnect behavior, update tests and documentation, and produce the native bundle.',
        'Verify the rebuilt bundle and all isolated behavior, preserving the owner confirmation requirement and recording the exact build.'
      ]
    }
  });
  const f = await fixture(t, async ({ run, artifactDir }) => {
    if (run.type !== 'decision') return done;
    reviews++;
    await mkdir(artifactDir, { recursive: true });
    await writeFile(join(artifactDir, 'result.json'), JSON.stringify(raw));
    throw Error('Peyton returned an invalid decision review. No ticket changes were applied.');
  });
  await f.note('Please revise this guide.');
  await f.until(t => t.decisionReviews.at(-1)?.status === 'failed');
  const before = f.get(),
    review = before.decisionReviews.at(-1),
    runBefore = f.app.store.get('runs', review.runId);
  const recovered = await f.request(`/api/tickets/${before.id}/decision-reviews/${review.id}/recover`, {});
  assert.equal(recovered.status, 200, JSON.stringify(recovered.data));
  const after = f.get();
  assert.equal(reviews, 1);
  assert.equal(after.revision, before.revision);
  assert.deepEqual(after.notes, before.notes);
  assert.deepEqual(after.phases, before.phases);
  assert.equal(after.decisionReviews.at(-1).status, 'ready');
  assert.deepEqual(after.decisionReviews.at(-1).proposal.revision.phases, ['Build', 'Verify']);
  assert.equal(after.decisionReviews.at(-1).recovery.sourceRunId, review.runId);
  assert.deepEqual(f.app.store.get('runs', review.runId), runBefore);
  assert.equal((await f.request(`/api/tickets/${before.id}/decision-reviews/${review.id}/recover`, {})).status, 409);
});

const mailPermission = {
  capability: 'external-changes',
  resource: 'Peyton Mail · Gmail message read status',
  actions: ['mark an unread message as read when opened'],
  limits: 'Only opened messages. No sending, deletion or other mailbox changes.'
};
test('AU-10, VF-02: automatic permission reuse rechecks Stop atomically and never rewrites the owner grant', async t => {
  const f = await fixture(t, async () => done);
  const grant = {
    id: 'existing',
    ...mailPermission,
    projectId: f.project.id,
    projectPath: f.project.path || '',
    status: 'approved',
    approvedBy: 'owner',
    approvedAt: new Date().toISOString(),
    sourceReviewId: 'original-owner-decision'
  };
  const project = f.app.store.put('projects', { ...f.app.store.get('projects', f.project.id), permissions: [grant] });
  const ticket = f.get();
  ticket.changeVersion = 1;
  ticket.changeLog = [];
  const review = {
    id: 'reuse',
    version: 1,
    status: 'ready',
    localAssessment: true,
    runId: null,
    proposal: assessment({ action: 'authorize', permissionRequest: mailPermission })
  };
  ticket.decisionReviews = [review];
  review.signature = decisionSignature(ticket, project);
  f.app.store.put('tickets', ticket);
  f.app.store.put('local_settings', { id: 'queue', paused: true });
  const job = (await f.request('/api/queue', { ticketId: ticket.id, mode: 'continue' })).data;
  f.app.store.put('queue', { ...job, status: 'paused', waitingOn: 'owner', pauseRequested: true });
  f.app.store.put('local_settings', { id: 'queue', paused: false });
  const stopped = await f.request(`/api/tickets/${ticket.id}/decision-reviews/${review.id}/resolve`, {
    resolution: 'approve',
    automatic: true
  });
  assert.equal(stopped.status, 409);
  assert.deepEqual(f.app.store.get('projects', project.id), project);
  f.app.store.put('queue', { ...f.app.store.get('queue', job.id), pauseRequested: false });
  const reused = await f.until(ticket => ticket.decisionReviews[0].status === 'applied');
  assert.equal(reused.decisionReviews[0].appliedBy, 'peyton');
  assert.equal(reused.decisionReviews[0].reusedPermissionId, 'existing');
  assert.deepEqual(f.app.store.get('projects', project.id), project);
  await f.until(ticket => ticket.status === 'review');
});
test('one approval saves exact project permission and queues Build and Verify; replay cannot grant twice', async t => {
  const prompts = [];
  const f = await fixture(t, async ({ run, prompt }) => {
    if (run.type === 'decision')
      return assessment({
        action: 'authorize',
        permissionRequest: mailPermission,
        summary:
          'Allow marking an opened message as read in Gmail. Approval saves this permission and starts Build; Verify follows. This behavior is not implemented yet.'
      });
    prompts.push({ run, prompt });
    return done;
  });
  let ticket = f.get();
  ticket.phases[0].name = 'Build';
  f.app.store.put('tickets', ticket);
  await f.note('Yes, mark messages as read when I open them.');
  const review = (await f.ready()).decisionReviews.at(-1);
  assert.equal(f.app.store.get('projects', f.project.id).permissions?.length ?? 0, 0);
  assert.equal(prompts.length, 0);
  const result = await f.resolve(review);
  assert.equal(result.status, 200, JSON.stringify(result.data));
  const applied = result.data.decisionReviews.at(-1);
  assert.ok(applied.approvedPermissionId);
  assert.ok(applied.continuationQueueId);
  const grant = f.app.store.get('projects', f.project.id).permissions[0];
  assert.equal(grant.id, applied.approvedPermissionId);
  assert.equal(grant.sourceReviewId, review.id);
  assert.equal(grant.projectId, f.project.id);
  assert.equal(grant.projectPath, f.project.path || '');
  assert.deepEqual(grant.actions, mailPermission.actions);
  assert.equal(grant.limits, mailPermission.limits);
  assert.equal((await f.resolve(review)).status, 409);
  await f.until(t => t.status === 'review');
  assert.equal(prompts.length, 2);
  assert.equal(prompts[0].run.phaseName, 'Build');
  assert.ok(prompts.every(({ run }) => run.context.projectPermissions.some(p => p.id === grant.id && p.executable)));
  assert.equal(f.app.store.get('projects', f.project.id).permissions.length, 1);
});
test('permission approval rejects stale project context and malformed requests without saving access', async t => {
  const f = await fixture(t, async ({ run }) =>
    run.type === 'decision' ? assessment({ action: 'authorize', permissionRequest: mailPermission }) : done
  );
  await f.note('Please allow this action.');
  const review = (await f.ready()).decisionReviews.at(-1);
  const project = f.app.store.get('projects', f.project.id);
  project.path = '/changed/project';
  f.app.store.put('projects', project);
  assert.equal((await f.resolve(review)).status, 409);
  assert.equal(f.app.store.get('projects', f.project.id).permissions?.length ?? 0, 0);
  assert.equal(f.app.store.all('queue').length, 0);
  const { validateDecision } = await import('../lib/decision-review.mjs');
  for (const permissionRequest of [
    null,
    { ...mailPermission, actions: [] },
    { ...mailPermission, limits: '' },
    { ...mailPermission, capability: 'all' }
  ])
    assert.throws(() => validateDecision(assessment({ action: 'authorize', permissionRequest })), /specific resource/);
  assert.throws(
    () => validateDecision(assessment({ permissionRequest: mailPermission })),
    /only supported with authorize/
  );
});
test('a queue failure rolls back the permission and approval together', async t => {
  const f = await fixture(t, async ({ run }) =>
    run.type === 'decision' ? assessment({ action: 'authorize', permissionRequest: mailPermission }) : done
  );
  await f.note('Allow the exact proposed change.');
  const review = (await f.ready()).decisionReviews.at(-1);
  await f.request('/api/queue/settings', { paused: true });
  for (let i = 0; i < 100; i++)
    f.app.store.put('queue', { id: `occupied-${i}`, ticketId: `other-${i}`, status: 'paused' });
  const before = structuredClone(f.get());
  assert.equal((await f.resolve(review)).status, 400);
  assert.deepEqual(f.get(), before);
  assert.equal(f.app.store.get('projects', f.project.id).permissions?.length ?? 0, 0);
});
test('permission approval can reopen completed Build while preserving Plan and its evidence', async t => {
  let buildId;
  const f = await fixture(t, async ({ run }) =>
    run.type === 'decision'
      ? assessment({ action: 'authorize', phaseId: buildId, permissionRequest: mailPermission })
      : done
  );
  let ticket = f.get();
  ticket.phases[0].name = 'Build';
  buildId = ticket.phases[0].id;
  ticket.phases = [
    { ...ticket.phases[0], id: 'earlier-plan', name: 'Plan', status: 'completed', evidence: 'Approved plan' },
    ...ticket.phases.map(p => ({ ...p, status: 'completed', evidence: 'Previous result' }))
  ];
  ticket.status = 'review';
  f.app.store.put('tickets', ticket);
  await f.note('Implement the approved real-account behavior.');
  const review = (await f.ready()).decisionReviews.at(-1);
  await f.request('/api/queue/settings', { paused: true });
  const result = await f.resolve(review);
  assert.equal(result.status, 200, JSON.stringify(result.data));
  assert.equal(f.get().phases[0].evidence, 'Approved plan');
  assert.equal(f.get().phases[1].status, 'pending');
  assert.equal(f.app.store.all('queue')[0].firstPhaseId, buildId);
});

const lookupQuestion =
  'Does the project’s permissions list in Peyton show that Peyton Mail may mark an unread Gmail message as read when opened? That entry is required to start Build. Choose “Yes, it’s listed,” “No, it’s missing,” or “I could not find the permissions list.”';
for (const typed of [false, true])
  test(`worker ${typed ? 'structured permission request' : 'internal permission lookup'} prepares approval without asking the owner to inspect settings`, async t => {
    let executions = 0;
    const f = await fixture(t, async ({ run, prompt }) => {
      if (run.type === 'decision') {
        assert.match(prompt, /authoritative active saved list/);
        return assessment({ action: 'authorize', permissionRequest: mailPermission });
      }
      executions++;
      if (executions === 1)
        return {
          outcome: 'needs_input',
          summary: 'The specific real-account action requires approval.',
          deliverables: [],
          questions: typed ? [] : [lookupQuestion],
          ...(typed ? { permissionRequest: mailPermission } : {})
        };
      assert.ok(run.context.projectPermissions.some(g => g.capability === 'external-changes'));
      return done;
    });
    await f.execute();
    let review = (await f.ready()).decisionReviews.at(-1);
    assert.equal(f.get().questions.length, 0);
    assert.equal(executions, 1);
    assert.equal(f.app.store.get('projects', f.project.id).permissions?.length ?? 0, 0);
    const source = f.app.store.all('runs').find(r => r.type === 'execute');
    assert.equal(source.result.questions.length, typed ? 0 : 1);
    assert.equal(
      f.app.store.all('notifications').find(n => n.runId === source.id).title,
      typed ? 'Permission approval needed' : 'Preparing a permission request'
    ); // Original worker evidence is retained.
    assert.equal((await f.resolve(review)).status, 200);
    await f.until(t => t.status === 'review');
    assert.equal(executions, 3);
  });
test('approving access resolves a legacy permissions lookup from the saved grant, with no fabricated user answer', async t => {
  const f = await fixture(t, async ({ run }) =>
    run.type === 'decision' ? assessment({ action: 'authorize', permissionRequest: mailPermission }) : done
  );
  const source = await f.execute();
  let ticket = f.get();
  ticket.questions.push({
    id: 'c31b6e0e-8aca-4205-a3dd-56dfc2e94f07',
    question: lookupQuestion,
    answer: '',
    runId: source.id,
    createdAt: new Date().toISOString()
  });
  f.app.store.put('tickets', ticket);
  await f.request(`/api/tickets/${ticket.id}/context-review`, {});
  const review = (await f.ready()).decisionReviews.at(-1);
  await f.request('/api/queue/settings', { paused: true });
  const result = await f.resolve(review);
  assert.equal(result.status, 200, JSON.stringify(result.data));
  ticket = f.get();
  const answer = ticket.questions[0];
  assert.equal(answer.answerOrigin, 'project_permissions');
  assert.ok(answer.answeredAt);
  assert.match(answer.answer, /Peyton checked its own saved active project permissions/);
  assert.match(answer.answer, /not a new approval/);
  assert.notEqual(answer.answer, 'Yes');
  assert.equal(ticket.condition, '');
  const { buildProjectKnowledge } = await import('../lib/project-knowledge.mjs');
  const knowledge = buildProjectKnowledge({
    project: f.app.store.get('projects', f.project.id),
    ticket: { id: 'another' },
    tickets: [ticket],
    runs: f.app.store.all('runs')
  });
  assert.ok(!knowledge.documents.some(d => d.ref === `question:${answer.id}`));
});
test('genuine choices still block access approval instead of being silently answered', async t => {
  const f = await fixture(t, async ({ run }) =>
    run.type === 'decision' ? assessment({ action: 'authorize', permissionRequest: mailPermission }) : done
  );
  const source = await f.execute();
  let ticket = f.get();
  ticket.questions.push({
    id: 'c31b6e0e-8aca-4205-a3dd-56dfc2e94f07',
    question: 'Should the project permission include saving drafts or only opening messages?',
    answer: '',
    runId: source.id,
    createdAt: new Date().toISOString()
  });
  f.app.store.put('tickets', ticket);
  await f.note('Review the requested access.');
  const review = (await f.ready()).decisionReviews.at(-1);
  assert.equal((await f.resolve(review)).status, 400);
  assert.equal(f.get().questions[0].answer, '');
  assert.equal(f.app.store.get('projects', f.project.id).permissions?.length ?? 0, 0);
});

test('bulk answers validate atomically, create one combined assessment, and unchanged saves make no extra call', async t => {
  let assessments = 0,
    executions = 0;
  const f = await fixture(t, async ({ run }) => {
    if (run.type === 'decision') {
      assessments++;
      return assessment();
    }
    executions++;
    return { ...done, outcome: 'needs_input', questions: ['Which audience?', 'Which format?'] };
  });
  await f.execute();
  let ticket = f.get(),
    before = structuredClone(ticket);
  const endpoint = `/api/tickets/${ticket.id}/answers`,
    answers = ticket.questions.map((q, i) => ({
      questionId: q.id,
      expectedAnswer: '',
      answer: i ? 'PDF' : 'Beginners'
    }));
  assert.equal(
    (await f.request(endpoint, { answers: [answers[0], { ...answers[1], questionId: 'missing' }] })).status,
    409
  );
  assert.deepEqual(f.get(), before);
  assert.equal((await f.request(endpoint, { answers })).status, 200);
  assert.equal(assessments, 0);
  const review = (await f.ready()).decisionReviews.at(-1);
  assert.equal(assessments, 1);
  assert.equal(executions, 1);
  assert.deepEqual(
    f.get().questions.map(q => q.answer),
    ['Beginners', 'PDF']
  );
  const unchanged = f.get().questions.map(q => ({ questionId: q.id, answer: q.answer, expectedAnswer: q.answer }));
  assert.equal((await f.request(endpoint, { answers: unchanged })).status, 200);
  assert.equal(f.get().decisionReviews.at(-1).id, review.id);
  assert.equal(assessments, 1);
  assert.equal((await f.request(endpoint, { answers })).status, 409);
});
test('individual answers wait for the remaining answers before one automatic review', async t => {
  let calls = 0;
  const f = await fixture(t, async ({ run }) =>
    run.type === 'decision'
      ? (calls++, assessment())
      : { ...done, outcome: 'needs_input', questions: ['Which audience?', 'Which format?'] }
  );
  await f.execute();
  const qs = f.get().questions;
  await f.request(`/api/tickets/${f.ticket.id}/questions/${qs[0].id}`, { answer: 'Beginners' });
  await new Promise(r => setTimeout(r, 1100));
  assert.equal(calls, 0);
  assert.equal(f.get().decisionReviews.at(-1).status, 'pending');
  await f.request(`/api/tickets/${f.ticket.id}/questions/${qs[1].id}`, { answer: 'PDF' });
  await f.ready();
  assert.equal(calls, 1);
});
test('repeated answered blocker pauses work before a third attempt; a new owner decision can change the approach', async t => {
  let executions = 0;
  const f = await fixture(t, async ({ run }) => {
    if (run.type === 'decision') return assessment({ action: 'resume' });
    executions++;
    return executions <= 2 ? { ...done, outcome: 'needs_input', questions: ['Did the app open?'] } : done;
  });
  await f.execute();
  const q = f.get().questions[0];
  await f.request(`/api/tickets/${f.ticket.id}/questions/${q.id}`, { answer: 'I could not try it.' });
  await f.resolve((await f.ready()).decisionReviews.at(-1));
  await f.until(t => t.condition === 'workflow_loop');
  assert.equal(executions, 2);
  assert.equal(f.get().questions.filter(q => !q.answer).length, 0);
  assert.ok(f.app.store.all('runs').some(r => r.loopDetected));
  const blocked = await f.request('/api/runs', { type: 'execute', ticketId: f.ticket.id });
  assert.equal(blocked.status, 409);
  assert.match(blocked.data.error, /repeated the same question/);
  assert.equal(executions, 2);
  await f.note('Use the isolated fixture instead; real-app confirmation can wait until the owner returns.');
  await f.until(t => t.status === 'review');
  assert.equal(f.get().decisionReviews.at(-1).appliedBy, 'peyton');
  assert.equal(executions, 4);
});
test('usage module is served and the usage endpoint enforces Space/project boundaries', async t => {
  const f = await fixture(t);
  const base = `http://127.0.0.1:${f.app.server.address().port}`;
  const module = await fetch(base + '/usage.js');
  assert.equal(module.status, 200);
  assert.match(module.headers.get('content-type'), /javascript/);
  assert.match(await module.text(), /usageMarkup/);
  await f.execute();
  const usage = await f.request(`/api/usage/personal/${f.project.id}`, undefined, 'GET');
  assert.equal(usage.status, 200);
  assert.equal(usage.data.total.aiCalls, 1);
  assert.equal((await f.request(`/api/usage/work/${f.project.id}`, undefined, 'GET')).status, 403);
});
test('direct permission cards ignore unrelated peer answers but retain ticket and project freshness checks', async t => {
  const f = await fixture(t, async () => ({
    outcome: 'needs_input',
    summary: 'Specific access is missing.',
    deliverables: [],
    questions: [],
    permissionRequest: mailPermission
  }));
  await f.execute();
  let review = (await f.ready()).decisionReviews.at(-1);
  assert.equal(review.localAssessment, true);
  assert.equal(review.runId, null);
  assert.ok(review.sourceRunId);
  const peer = (
    await f.request('/api/tickets', {
      projectId: f.project.id,
      title: 'Other project work',
      requirements: 'Separate.',
      acceptance: 'Checked.',
      provider: 'codex',
      phases: ['Build']
    })
  ).data;
  peer.notes.push({
    id: 'c31b6e0e-8aca-4205-a3dd-56dfc2e94f07',
    text: 'An unrelated confirmed preference.',
    source: 'decision',
    createdAt: new Date().toISOString()
  });
  f.app.store.put('tickets', peer);
  const project = f.app.store.get('projects', f.project.id);
  f.app.store.put('projects', { ...project, brief: 'Changed project constraints' });
  assert.equal((await f.resolve(review)).status, 409);
  f.app.store.put('projects', project);
  await f.request('/api/queue/settings', { paused: true });
  assert.equal((await f.resolve(review)).status, 200);
  assert.ok(f.get().decisionReviews.at(-1).approvedPermissionId);
});
