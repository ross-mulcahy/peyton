import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createConnections } from '../lib/connections.mjs';
import { createBilling, deepseekSystem } from '../lib/billing.mjs';
import { runAnthropic } from '../lib/anthropic.mjs';
import { temporaryWorkspace } from './temporary-workspace.mjs';

const apiKey = 'private-fixture-key',
  model = 'claude-test-1',
  credentials = { apiKey, model };
const metadata = { type: 'model', id: model, display_name: 'Claude Test 1' };
const privateFile = dir => join(dir, 'connections.private.json');
const directory = async t => (await temporaryWorkspace(t, 'peyton-anthropic-')).dir;

test('model discovery uses a typed key without saving it, strips metadata and can reuse a saved key', async t => {
  const dir = await directory(t);
  const calls = [];
  const c = await createConnections(dir, {
    env: {},
    fetchImpl: async (url, options) => {
      calls.push({ url, ...options });
      return Response.json({
        data: [
          { ...metadata, secret: apiKey },
          metadata,
          { id: '../model' },
          { id: 'claude-test-2', display_name: 'Claude ' + apiKey },
          null
        ]
      });
    }
  });
  assert.equal(c.publicStatus('anthropic').enabled, false);
  assert.equal(c.publicStatus('anthropic').model, '');
  await assert.rejects(c.anthropicModels({}), /API key/);
  assert.deepEqual(await c.anthropicModels({ apiKey }), {
    models: [
      { id: model, name: 'Claude Test 1' },
      { id: 'claude-test-2', name: 'claude-test-2' }
    ]
  });
  assert.equal(c.publicStatus('anthropic').configured, false);
  await assert.rejects(stat(privateFile(dir)), { code: 'ENOENT' });
  await c.save(credentials, 'anthropic');
  await c.anthropicModels({ apiKey: '' });
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.url, 'https://api.anthropic.com/v1/models?limit=1000');
    assert.equal(call.headers['x-api-key'], apiKey);
    assert.equal(call.headers['anthropic-version'], '2023-06-01');
    assert.equal(call.method, 'GET');
    assert.equal(call.redirect, 'error');
    assert.equal(call.body, undefined);
  }
});

test('model verification is private, generation free, tied to key and model, and removable without a model', async t => {
  const dir = await directory(t);
  const calls = [];
  const c = await createConnections(dir, {
    env: {},
    fetchImpl: async (url, options) => {
      calls.push({ url, ...options });
      return Response.json({ ...metadata, id: model + '-20240217', secret: apiKey });
    }
  });
  await assert.rejects(c.save({ apiKey }, 'anthropic'), /Model ID/);
  for (const bad of [apiKey, 'sk-ant-fixture', 'vendor/claude-test-1', 'claude-../token', 'claude-sk-ant-fixture']) {
    await assert.rejects(c.save({ apiKey, model: bad }, 'anthropic'), /model/i);
    assert.throws(() => c.validateModel('anthropic', bad), /model/i);
  }
  c.validateModel('openrouter', 'vendor/model');
  await c.save(credentials, 'anthropic');
  const status = await c.check('anthropic');
  assert.equal(status.lastCheck.ok, true);
  assert.equal(status.lastCheck.creditAvailable, null);
  assert.ok(!JSON.stringify(status).includes(apiKey));
  assert.equal(calls[0].url, 'https://api.anthropic.com/v1/models/' + model);
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].headers['x-api-key'], apiKey);
  assert.equal(calls[0].body, undefined);
  assert.equal(calls[0].redirect, 'error');
  assert.equal((await stat(privateFile(dir))).mode & 0o777, 0o600);
  const reopened = await createConnections(dir, { env: {} });
  assert.deepEqual(reopened.publicStatus('anthropic'), status);
  assert.equal((await c.save({ model: 'claude-test-2' }, 'anthropic')).lastCheck, null);
  assert.equal((await c.check('anthropic')).lastCheck.ok, false);
  assert.equal((await c.save({ apiKey: 'changed-key' }, 'anthropic')).lastCheck, null);
  const removed = await c.save({ removeKey: true, model: '' }, 'anthropic');
  assert.equal(removed.enabled, false);
  assert.equal(removed.configured, false);
  assert.ok(!(await readFile(privateFile(dir), 'utf8')).includes('changed-key'));
  await assert.rejects(c.check('anthropic'), /Save and enable/);
});

test('environment settings require opt-in and a changed model cannot inherit an in-flight check', async t => {
  const dir = await directory(t);
  const env = { ANTHROPIC_API_KEY: apiKey, ANTHROPIC_MODEL: apiKey };
  const reply = Promise.withResolvers();
  const c = await createConnections(dir, { env, fetchImpl: () => reply.promise });
  assert.equal(c.publicStatus('anthropic').model, '');
  env.ANTHROPIC_MODEL = model;
  assert.equal(c.publicStatus('anthropic').enabled, false);
  assert.equal(c.publicStatus('anthropic').available, false);
  await c.save({ enabled: true }, 'anthropic');
  const checking = c.check('anthropic');
  await c.save({ model: 'claude-test-2' }, 'anthropic');
  reply.resolve(Response.json(metadata));
  await assert.rejects(checking, { status: 409 });
  assert.equal(c.publicStatus('anthropic').lastCheck, null);
  assert.ok(!(await readFile(privateFile(dir), 'utf8')).includes(apiKey));
});

test('provider failures cannot expose key or response body in check or discovery errors', async t => {
  const dir = await directory(t);
  for (const status of [401, 403, 404, 429, 500, 200, 0]) {
    const c = await createConnections(dir, {
      env: {},
      fetchImpl: async () => {
        if (!status) throw Error(apiKey);
        return new Response(apiKey, { status });
      }
    });
    await c.save(credentials, 'anthropic');
    await assert.rejects(c.anthropicModels({}), error => !error.message.includes(apiKey));
    const { lastCheck } = await c.check('anthropic');
    assert.equal(lastCheck.ok, false);
    assert.ok(!JSON.stringify(lastCheck).includes(apiKey));
  }
});

const usage = { input_tokens: 15, output_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 80 };
const reply = { stop_reason: 'end_turn', content: [{ type: 'text', text: '{"answer":"ok"}' }], usage };
const request = events => ({
  run: { type: 'chat', provider: 'anthropic', model: 'claude-test-2', billing: { maxOutputTokens: 1500 } },
  prompt: 'Project question',
  signal: new AbortController().signal,
  onEvent: event => events.push(event),
  credentials
});

test('the text worker sends one bounded Messages request and reconciles disjoint cache totals', async () => {
  const events = [],
    calls = [],
    input = request(events);
  const result = await runAnthropic(input, async (url, options) => {
    calls.push({ url, ...options });
    return Response.json({
      ...reply,
      usage: { ...usage, cost: 0, secret: apiKey },
      content: [{ type: 'thinking', thinking: 'private' }, ...reply.content]
    });
  });
  assert.deepEqual(result, { answer: 'ok' });
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(call.signal, input.signal);
  assert.equal(call.headers['x-api-key'], apiKey);
  assert.equal(call.headers['anthropic-version'], '2023-06-01');
  assert.equal(call.method, 'POST');
  assert.equal(call.redirect, 'error');
  assert.deepEqual(JSON.parse(call.body), {
    system: deepseekSystem,
    max_tokens: 1500,
    model: 'claude-test-2',
    messages: [{ role: 'user', content: input.prompt }]
  });
  assert.ok(!JSON.stringify(events).includes('private'));
  const billed = createBilling({}).finish({
    events,
    billing: { rate: { inputUsd: 10, outputUsd: 50, cacheInputUsd: 1 }, uncertain: true }
  });
  assert.equal(billed.usage.inputTokens, 100);
  assert.equal(billed.usage.cachedInputTokens, 80);
  assert.equal(billed.billing.accountedUsd, 0.00078);
});

test('disabled, editing, unbounded and cancelled requests never send content', async () => {
  let count = 0;
  const send = async () => {
    count++;
    return Response.json(reply);
  };
  for (const overrides of [
    { credentials: null },
    { credentials: { ...credentials, enabled: false } },
    { run: { allowEdits: true } },
    { run: { model: 'invalid' } },
    { run: { billing: { maxOutputTokens: 6001 } } },
    { signal: AbortSignal.abort() }
  ]) {
    await assert.rejects(runAnthropic({ ...request([]), ...overrides }, send));
  }
  assert.equal(count, 0);
});

test('truncation, unexpected tools and malformed results preserve usage without exposing response text or retrying', async () => {
  for (const malformed of [
    { stop_reason: 'max_tokens' },
    { stop_reason: 'refusal' },
    { content: [{ type: 'tool_use' }] },
    { content: [{ type: 'text', text: apiKey }] },
    { content: [{ type: 'text', text: '[]' }] }
  ]) {
    const events = [];
    let count = 0;
    await assert.rejects(
      runAnthropic(request(events), async () => {
        count++;
        return Response.json({ ...reply, ...malformed });
      }),
      error => !error.message.includes(apiKey)
    );
    assert.equal(count, 1);
    assert.equal(events.at(-1).usage.output_tokens, 10);
  }
  for (const fetchImpl of [
    async () => new Response(apiKey, { status: 429 }),
    async () => new Response(apiKey),
    async () => {
      throw Error(apiKey);
    }
  ]) {
    await assert.rejects(runAnthropic(request([]), fetchImpl), error => !error.message.includes(apiKey));
  }
  const events = [];
  await runAnthropic(request(events), async () =>
    Response.json({ ...reply, usage: { ...usage, cache_read_input_tokens: -1 } })
  );
  const billed = createBilling({}).finish({ events, billing: { uncertain: true, accountedUsd: 0.25 } });
  assert.deepEqual(billed.billing, { uncertain: true, accountedUsd: 0.25 });
});
