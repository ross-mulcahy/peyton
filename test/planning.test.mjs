import { assessment } from './decision-helpers.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createApp } from '../server.mjs';
import { buildPrompt } from '../lib/workers.mjs';
import { validateBackup } from '../lib/backups.mjs';

const result = {
  outcome: 'completed',
  summary: 'Saved and verified the phase output.',
  deliverables: ['Verified output'],
  questions: []
};
async function fixture(t, worker = async () => result, overrides = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'peyton-planning-'));
  const app = createApp({
    dataDir: directory,
    checkCodex: async () => ({ available: true }),
    connectionOptions: { env: {} },
    workers: {
      codex: args => (args.run.type === 'decision' ? assessment() : worker(args)),
      deepseek: args => (args.run.type === 'decision' ? assessment() : worker(args))
    },
    ...overrides
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${app.server.address().port}`;
  const csrf = (await (await fetch(url + '/api/state')).json()).csrf;
  async function request(path, body, method = 'POST') {
    const response = await fetch(url + path, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json', 'X-Peyton-Token': csrf },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    return { status: response.status, data: await response.json() };
  }
  const project = (
    await request('/api/projects', { name: 'Planning fixture', workspace: 'work', brief: 'A focused project' })
  ).data;
  const ticket = async (input = {}) =>
    (
      await request('/api/tickets', {
        projectId: project.id,
        title: 'Planning task',
        requirements: 'Produce output',
        acceptance: 'Inspected output exists',
        phases: ['Produce'],
        ...input
      })
    ).data;
  const plan = (ticket, input) => request(`/api/tickets/${ticket.id}/planning`, input);
  const wait = async runId => {
    for (let i = 0; i < 200; i++) {
      const run = app.store.get('runs', runId);
      if (run.status !== 'running') return run;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw Error('Run timeout');
  };
  const accept = async ticket => {
    const current = app.store.get('tickets', ticket.id);
    for (const phase of current.phases)
      if (phase.status !== 'completed')
        assert.equal(
          (
            await request(`/api/tickets/${ticket.id}/phases/${phase.id}/complete`, {
              evidence: 'Inspected prerequisite evidence'
            })
          ).status,
          200
        );
    const ready = app.store.get('tickets', ticket.id);
    return request(`/api/tickets/${ticket.id}/review`, {
      decision: 'accept',
      revision: ready.revision,
      expectedUpdatedAt: ready.updatedAt
    });
  };
  t.after(async () => {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { app, request, project, ticket, plan, wait, accept, directory };
}

test('dependencies block AI and manual work until human acceptance, hand off evidence, and block again after reopening', async t => {
  let prompt;
  const f = await fixture(t, async args => {
    prompt = args.prompt;
    return result;
  });
  const upstream = await f.ticket({ title: 'Prerequisite' });
  const downstream = await f.ticket({ title: 'Dependent', dependencies: [upstream.id] });
  assert.equal((await f.request('/api/runs', { type: 'execute', ticketId: downstream.id })).status, 409);
  assert.equal(
    (
      await f.request(`/api/tickets/${downstream.id}/phases/${downstream.phases[0].id}/complete`, {
        evidence: 'Should be blocked'
      })
    ).status,
    409
  );
  await f.request(`/api/tickets/${upstream.id}/phases/${upstream.phases[0].id}/complete`, {
    evidence: 'Specific upstream result'
  });
  assert.equal(
    (await f.request('/api/runs', { type: 'execute', ticketId: downstream.id })).status,
    409,
    'Review is not acceptance'
  );
  await f.accept(upstream);
  const started = await f.request('/api/runs', { type: 'execute', ticketId: downstream.id });
  assert.equal(started.status, 200);
  await f.wait(started.data.id);
  assert.match(prompt, /Specific upstream result/);
  assert.equal(started.data.context.dependencies[0].title, 'Prerequisite');
  const accepted = f.app.store.get('tickets', upstream.id);
  await f.request(`/api/tickets/${upstream.id}/review`, {
    decision: 'request_changes',
    revision: accepted.revision,
    expectedUpdatedAt: accepted.updatedAt,
    phaseId: accepted.phases[0].id,
    feedback: 'Upstream needs correction'
  });
  const current = f.app.store.get('tickets', downstream.id);
  assert.equal(
    (
      await f.request(`/api/tickets/${downstream.id}/review`, {
        revision: current.revision,
        expectedUpdatedAt: current.updatedAt,
        decision: 'accept'
      })
    ).status,
    409
  );
});

test('dependency graph rejects self links, cycles, duplicate/missing links, and other projects without partial writes', async t => {
  const f = await fixture(t),
    a = await f.ticket(),
    b = await f.ticket(),
    c = await f.ticket();
  assert.equal((await f.plan(b, { dependencies: [a.id] })).status, 200);
  assert.equal((await f.plan(c, { dependencies: [b.id] })).status, 200);
  for (const dependencies of [[a.id], [c.id], [b.id, b.id], ['missing']])
    assert.equal((await f.plan(a, { dependencies })).status, 400);
  const otherProject = (await f.request('/api/projects', { name: 'Other', workspace: 'personal' })).data;
  const other = await f.ticket({ projectId: otherProject.id });
  assert.equal((await f.plan(a, { dependencies: [other.id] })).status, 400);
  assert.deepEqual(f.app.store.get('tickets', a.id).dependencies, []);
  const before = f.app.store.all('tickets').length;
  assert.equal(
    (await f.request('/api/tickets', { projectId: f.project.id, title: 'Invalid create', dependencies: [other.id] }))
      .status,
    400
  );
  assert.equal(f.app.store.all('tickets').length, before);
  const stale = await f.plan(a, { expectedUpdatedAt: 'stale', dependencies: [] });
  assert.equal(stale.status, 409);
});

test('phase assignments choose distinct providers/models/efforts, preserve handoff, and manual phases cannot dispatch AI', async t => {
  const seen = [];
  const f = await fixture(t, async args => {
    seen.push(args);
    return result;
  });
  await f.request('/api/connections/deepseek', { apiKey: 'fake-test-key' });
  const ticket = await f.ticket({
    phases: [
      { name: 'Research', assignment: { provider: 'deepseek', model: 'test-research-model' } },
      { name: 'Implement', assignment: { provider: 'codex', model: 'test-coding-model', effort: 'high' } },
      { name: 'Check', assignment: { provider: 'manual' } }
    ]
  });
  await f.request('/api/billing/rates', { rates: [{ model: 'test-research-model', inputUsd: 1, outputUsd: 1 }] });
  await f.request(`/api/tickets/${ticket.id}/budget`, { budgetUsd: 1 });
  for (const phase of ticket.phases.slice(0, 2)) {
    const input = { type: 'execute', ticketId: ticket.id };
    if (phase.assignment.provider === 'deepseek') {
      const quote = (await f.request('/api/runs/quote', input)).data;
      Object.assign(input, { approvePaid: true, approvedMaxUsd: quote.reservationUsd, quoteKey: quote.quoteKey });
    }
    const started = await f.request('/api/runs', input);
    assert.equal(started.status, 200);
    await f.wait(started.data.id);
    assert.equal(started.data.provider, phase.assignment.provider);
    assert.equal(started.data.model, phase.assignment.model);
    assert.equal(started.data.effort, phase.assignment.effort);
  }
  assert.match(seen[1].prompt, /Saved and verified the phase output/);
  assert.equal((await f.request('/api/runs', { type: 'execute', ticketId: ticket.id, provider: 'codex' })).status, 400);
  assert.equal(
    (
      await f.request(`/api/tickets/${ticket.id}/phases/${ticket.phases[2].id}/complete`, {
        evidence: 'Human inspection'
      })
    ).status,
    200
  );
  // Completed phases keep the assignment that did the work, baselined or not.
  const rerouted = await f.plan(ticket, { assignments: [{ phaseId: ticket.phases[0].id, provider: 'codex' }] });
  assert.equal(rerouted.status, 400);
  assert.match(rerouted.data.error, /Reopen completed work/);
  const edited = await f.request(`/api/tickets/${ticket.id}`, { requirements: 'Revised scope' }, 'PATCH');
  assert.equal(edited.status, 409);
  const locked = f.app.store.get('tickets', ticket.id);
  assert.equal(locked.phases[1].assignment.model, 'test-coding-model');
  assert.equal(locked.phases[2].assignment.provider, 'manual');
});

test('phase assignment permissions are enforced on save and dispatch; invalid updates are atomic', async t => {
  const f = await fixture(t),
    ticket = await f.ticket({ phases: ['A', 'B'] });
  await f.request('/api/provider-policies', { work: ['codex'], personal: [] });
  assert.equal(
    (
      await f.plan(ticket, {
        dependencies: [],
        assignments: [
          { phaseId: ticket.phases[0].id, provider: 'codex' },
          { phaseId: ticket.phases[1].id, provider: 'deepseek' }
        ]
      })
    ).status,
    403
  );
  assert.equal(f.app.store.get('tickets', ticket.id).phases[0].assignment.provider, null);
  assert.equal(
    (await f.plan(ticket, { assignments: [{ phaseId: ticket.phases[0].id, provider: 'claude' }] })).status,
    400
  );
  assert.equal(
    (await f.plan(ticket, { assignments: [{ phaseId: ticket.phases[0].id, provider: 'codex', effort: 'high' }] }))
      .status,
    200
  );
  await f.request('/api/provider-policies', { work: [], personal: [] });
  assert.equal((await f.request('/api/runs', { type: 'execute', ticketId: ticket.id })).status, 403);
});

test('project context and current decisions reach scope and execution while run snapshots retain history', async t => {
  const prompts = [];
  const f = await fixture(t, async args => {
    prompts.push(args.prompt);
    return result;
  });
  await f.request(
    `/api/projects/${f.project.id}`,
    {
      name: f.project.name,
      context: {
        goals: 'Useful local planning',
        constraints: 'No paid fallback',
        references: 'Internal reference notes'
      }
    },
    'PATCH'
  );
  const first = (
    await f.request(`/api/projects/${f.project.id}/decisions`, {
      text: 'Use strategy A',
      rationale: 'Original reasoning'
    })
  ).data.decisions[0];
  const second = await f.request(`/api/projects/${f.project.id}/decisions`, {
    text: 'Use strategy B',
    rationale: 'Changed constraint',
    supersedes: first.id
  });
  assert.equal(second.status, 200);
  assert.equal(
    (
      await f.request(`/api/projects/${f.project.id}/decisions`, {
        text: 'Invalid duplicate replacement',
        supersedes: first.id
      })
    ).status,
    400
  );
  const ticket = await f.ticket();
  const started = (await f.request('/api/runs', { type: 'execute', ticketId: ticket.id })).data;
  await f.wait(started.id);
  assert.match(prompts[0], /Useful local planning/);
  assert.match(prompts[0], /Use strategy B/);
  assert.doesNotMatch(prompts[0], /Use strategy A/);
  assert.equal(started.context.project.decisions.length, 2);
  const project = f.app.store.get('projects', f.project.id);
  const scope = buildPrompt({ type: 'scope', project, brief: 'Plan next work' });
  assert.match(scope, /Internal reference notes/);
  assert.match(scope, /No paid fallback/);
  assert.match(scope, /Use strategy B/);
  await f.request(`/api/projects/${project.id}`, { name: project.name, context: { goals: 'Changed goals' } }, 'PATCH');
  assert.equal(f.app.store.get('runs', started.id).context.project.context.goals, 'Useful local planning');
  assert.equal(
    (await f.request(`/api/projects/${project.id}`, { name: project.name, expectedUpdatedAt: 'stale' }, 'PATCH'))
      .status,
    409
  );
});

test('active dependent runs lock prerequisites and project decisions', async t => {
  let release;
  const f = await fixture(
    t,
    async () =>
      new Promise(resolve => {
        release = () => resolve(result);
      })
  );
  const a = await f.ticket(),
    b = await f.ticket({ dependencies: [a.id] });
  await f.accept(a);
  const started = (await f.request('/api/runs', { type: 'execute', ticketId: b.id })).data;
  assert.equal(
    (await f.request(`/api/tickets/${a.id}`, { requirements: 'Changed while needed' }, 'PATCH')).status,
    409
  );
  assert.equal((await f.plan(b, { dependencies: [] })).status, 409);
  assert.equal((await f.request(`/api/projects/${f.project.id}/decisions`, { text: 'Wait until idle' })).status, 409);
  release();
  await f.wait(started.id);
});

test('backups round-trip dependencies, assignments and decision history, rejecting invalid graphs and assignments', async t => {
  const f = await fixture(t),
    a = await f.ticket(),
    b = await f.ticket({
      dependencies: [a.id],
      phases: [{ name: 'Draft', assignment: { provider: 'codex', effort: 'high', model: 'test-model' } }]
    });
  await f.request(`/api/projects/${f.project.id}/decisions`, {
    text: 'Use local storage',
    rationale: 'Low ongoing cost'
  });
  const saved = (await f.request('/api/backups', {})).data;
  const backup = (await f.request(`/api/backups/${saved.id}/download`, undefined, 'GET')).data;
  const invalid = structuredClone(backup);
  invalid.data.tickets[0].dependencies = [b.id];
  const rehash = value => {
    value.sha256 = createHash('sha256')
      .update(JSON.stringify({ createdAt: value.createdAt, data: value.data, files: value.files }))
      .digest('hex');
    return value;
  };
  assert.throws(() => validateBackup(rehash(invalid)), /cycle/);
  const invalidAssignment = structuredClone(backup);
  invalidAssignment.data.tickets[1].phases[0].assignment.provider = 'unknown';
  assert.throws(() => validateBackup(rehash(invalidAssignment)), /phase worker/);
  const preview = (await f.request('/api/backups/preview', { backup })).data;
  assert.equal((await f.request('/api/backups/restore', { token: preview.token, confirm: true })).status, 200);
  assert.deepEqual(f.app.store.get('tickets', b.id).dependencies, [a.id]);
  assert.equal(f.app.store.get('tickets', b.id).phases[0].assignment.effort, 'high');
  assert.equal(f.app.store.get('projects', f.project.id).decisions[0].rationale, 'Low ongoing cost');
});

test('dispatch rejects planning changes made while authentication is pending', async t => {
  let checking = false,
    release;
  const f = await fixture(t, async () => result, {
    checkCodex: async () => {
      if (!checking) return { available: true };
      await new Promise(resolve => {
        release = resolve;
      });
      return { available: true };
    }
  });
  const ticket = await f.ticket();
  checking = true;
  const started = f.request('/api/runs', { type: 'execute', ticketId: ticket.id });
  for (let i = 0; i < 50 && !release; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(release);
  assert.equal(
    (await f.plan(ticket, { assignments: [{ phaseId: ticket.phases[0].id, provider: 'manual' }] })).status,
    200
  );
  release();
  assert.equal((await started).status, 409);
  assert.equal(f.app.store.all('runs').length, 0);
});

test('a baselined ticket keeps its scope and prerequisites but its remaining phases can change worker', async t => {
  const f = await fixture(t, async () => result);
  const other = await f.ticket({ title: 'Other' });
  const ticket = await f.ticket({ title: 'Routed', phases: ['Build', 'Verify'] });
  const [build, verify] = ticket.phases;
  assert.equal(
    (await f.request(`/api/tickets/${ticket.id}/phases/${build.id}/complete`, { evidence: 'Built by hand' })).status,
    200
  );
  const baselined = f.app.store.get('tickets', ticket.id);
  assert.ok(baselined.baseline);
  const changed = await f.plan(ticket, {
    assignments: [{ phaseId: verify.id, provider: 'manual', model: '', effort: 'high' }]
  });
  assert.equal(changed.status, 200, JSON.stringify(changed.data));
  const routed = f.app.store.get('tickets', ticket.id);
  assert.deepEqual(routed.phases[1].assignment, { provider: 'manual', model: '', effort: 'high' });
  assert.equal(routed.revision, baselined.revision);
  assert.deepEqual(routed.baseline, baselined.baseline);
  assert.equal(routed.routingHistory.length, 1);
  assert.equal(routed.routingHistory[0].phaseId, verify.id);
  assert.deepEqual(routed.routingHistory[0].to, { provider: 'manual', model: '', effort: 'high' });
  // Same prerequisites are fine; new ones are scope and stay locked.
  assert.equal((await f.plan(ticket, { dependencies: [], assignments: [] })).status, 200);
  assert.equal((await f.plan(ticket, { dependencies: [other.id], assignments: [] })).status, 409);
  // The completed phase keeps the assignment that did the work.
  assert.equal(
    (await f.plan(ticket, { assignments: [{ phaseId: build.id, provider: 'manual', model: '', effort: 'low' }] }))
      .status,
    400
  );
  assert.equal(f.app.store.get('tickets', ticket.id).routingHistory.length, 1);
});
