import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createApp } from '../server.mjs';
import { outputRetryPrompt } from '../lib/workers.mjs';
import { addUsage } from '../lib/ai-usage.mjs';

const valid = {
  outcome: 'needs_input',
  summary: 'Drafted the page. One product choice is open.',
  deliverables: ['Draft page'],
  questions: ['Which audience should the page address first?'],
  permissionRequest: null
};
const malformed = { ...valid, outcome: 'done' };

async function fixture(t, worker) {
  const directory = await mkdtemp(join(tmpdir(), 'peyton-output-retry-'));
  const app = createApp({
    dataDir: directory,
    connectionOptions: { env: {} },
    checkCodex: async () => ({ available: true }),
    workers: { codex: worker }
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`,
    token = (await (await fetch(base + '/api/state')).json()).csrf;
  const post = async (path, body = {}) => {
    const r = await fetch(base + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Peyton-Token': token },
      body: JSON.stringify(body)
    });
    return { status: r.status, data: await r.json() };
  };
  const project = (await post('/api/projects', { name: 'Synthetic retry project', workspace: 'personal' })).data;
  const ticket = (
    await post('/api/tickets', {
      projectId: project.id,
      title: 'Write a landing page',
      requirements: 'Synthetic task.',
      acceptance: 'A draft exists.',
      phases: ['Build'],
      provider: 'codex'
    })
  ).data;
  return { app, post, ticket };
}
const finished = async (app, count) => {
  for (let i = 0; i < 300; i++) {
    const runs = app.store.all('runs');
    if (runs.length >= count && runs.every(r => r.status !== 'running')) return runs;
    await new Promise(r => setTimeout(r, 10));
  }
  throw Error('Timed out waiting for runs');
};

test('the correction note names the rejection and the limits, and only appears on a retry', () => {
  const note = outputRetryPrompt('execute', Error('Worker returned an invalid execution result.'));
  assert.match(note, /CORRECTION \(one retry\)/);
  assert.match(note, /invalid execution result/);
  assert.match(note, /at most 30 strings/);
  assert.match(note, /do not redo it/);
  assert.match(
    outputRetryPrompt('decision', Error('Peyton returned an invalid decision review: x')),
    /at most 8 drafts/
  );
  assert.doesNotMatch(outputRetryPrompt('scope', Error('bad')), /do not redo/);
  assert.deepEqual(addUsage({ inputTokens: 5, outputTokens: 1 }, { inputTokens: 7, outputTokens: 2 }), {
    inputTokens: 12,
    outputTokens: 3
  });
});

test('a malformed execution result is retried once with a hint and the run records it', async t => {
  const prompts = [];
  const f = await fixture(t, async ({ prompt, onEvent }) => {
    prompts.push(prompt);
    await new Promise(r => setTimeout(r, 2));
    onEvent({ type: 'usage', usage: { input_tokens: 100, output_tokens: 10 } });
    return structuredClone(prompts.length === 1 ? malformed : valid);
  });
  const start = await f.post('/api/runs', { type: 'execute', ticketId: f.ticket.id });
  assert.equal(start.status, 200, JSON.stringify(start.data));
  const [run] = await finished(f.app, 1);
  assert.equal(prompts.length, 2);
  assert.ok(!prompts[0].includes('CORRECTION'));
  assert.ok(prompts[1].startsWith(prompts[0]));
  assert.match(prompts[1], /Peyton rejected your previous JSON result: Worker returned an invalid execution result/);
  assert.equal(run.status, 'succeeded', run.error);
  assert.equal(run.result.outcome, 'needs_input');
  assert.match(run.outputRetry.error, /invalid execution result/);
  assert.equal(run.usage.inputTokens, 200);
  assert.ok(run.events.some(e => e.type === 'status' && /asked once for a corrected one/.test(e.text)));
  assert.equal(f.app.store.get('tickets', f.ticket.id).questions.length, 1);
});

test('a second malformed result fails the run without a further retry', async t => {
  let calls = 0;
  const f = await fixture(t, async () => {
    calls++;
    return structuredClone(malformed);
  });
  await f.post('/api/runs', { type: 'execute', ticketId: f.ticket.id });
  const [run] = await finished(f.app, 1);
  assert.equal(calls, 2);
  assert.equal(run.status, 'failed');
  assert.equal(run.error, 'Worker returned an invalid execution result.');
  assert.ok(run.outputRetry);
});

test('corrected-output retries count against the phase fix budget', async t => {
  let calls = 0;
  const f = await fixture(t, async () => {
    calls++;
    return structuredClone(malformed);
  });
  const ticket = f.app.store.get('tickets', f.ticket.id);
  // Two earlier runs of this phase already used their retry (the fix budget is two).
  for (const n of [1, 2])
    f.app.store.put('runs', {
      id: `1111111${n}-1111-4111-8111-111111111111`,
      type: 'execute',
      projectId: ticket.projectId,
      ticketId: ticket.id,
      phaseId: ticket.phases[0].id,
      revision: ticket.revision,
      status: 'failed',
      startedAt: new Date(Date.now() - 60000 * n).toISOString(),
      endedAt: new Date(Date.now() - 60000 * n).toISOString(),
      error: 'Worker returned an invalid execution result.',
      result: null,
      events: [],
      outputRetry: { error: 'Worker returned an invalid execution result.', at: new Date().toISOString() }
    });
  const start = await f.post('/api/runs', { type: 'execute', ticketId: f.ticket.id });
  assert.equal(start.status, 200, JSON.stringify(start.data));
  const runs = await finished(f.app, 3),
    run = runs.find(r => r.id === start.data.id);
  assert.equal(calls, 1);
  assert.equal(run.status, 'failed');
  assert.equal(run.outputRetry, undefined);
});
