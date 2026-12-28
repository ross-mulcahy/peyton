import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConnections } from '../lib/connections.mjs';
import { createBilling, agenticAllowance } from '../lib/billing.mjs';
import { capabilities, meteredProviders, workerProviders } from '../lib/providers.mjs';
import { openRouterCodexConfig, runOpenRouter } from '../lib/workers.mjs';
import { withoutCredentials } from '../lib/child-env.mjs';

test('OpenRouter is a metered provider that works in the Codex harness', () => {
  assert.deepEqual(workerProviders, ['codex', 'deepseek', 'openrouter', 'anthropic']);
  assert.deepEqual(meteredProviders, ['deepseek', 'openrouter', 'anthropic']);
  const c = capabilities('openrouter');
  assert.equal(c.billing, 'metered');
  assert.equal(c.localFiles, true);
  assert.equal(c.commandLog, true);
  assert.equal(c.images, false);
});

test('OpenRouter connection starts disabled, needs a model, and its check reads the key limit without a generation', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'peyton-openrouter-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const requests = [];
  let key = { label: 'peyton', limit: 20, limit_remaining: 12.5, usage: 7.5 };
  const connections = await createConnections(directory, {
    env: {},
    fetchImpl: async (url, options) => {
      requests.push({ url, options });
      return new Response(JSON.stringify({ data: key }), { status: 200 });
    }
  });
  assert.equal(connections.publicStatus('openrouter').enabled, false);
  assert.equal(connections.publicStatus('deepseek').enabled, true, 'DeepSeek keeps its earlier default');
  await assert.rejects(connections.save({ apiKey: 'or-secret', model: '' }, 'openrouter'), /Model ID/);
  await assert.rejects(connections.save({ apiKey: 'or-secret', model: 'a b' }, 'openrouter'), /spaces/);
  const saved = await connections.save({ apiKey: 'or-secret', model: 'vendor/model-1', enabled: true }, 'openrouter');
  assert.equal(saved.available, true);
  assert.ok(!JSON.stringify(saved).includes('or-secret'));
  assert.equal(connections.publicStatus('deepseek').configured, false, 'providers keep separate keys');
  const checked = await connections.check('openrouter');
  assert.equal(requests[0].url, 'https://openrouter.ai/api/v1/key');
  assert.equal(requests[0].options.body, undefined);
  assert.equal(checked.lastCheck.limitUsd, 20);
  assert.equal(checked.lastCheck.limitRemainingUsd, 12.5);
  assert.match(checked.lastCheck.message, /\$12\.50 of its \$20\.00 limit/);
  key = { label: 'peyton', limit: null, limit_remaining: null };
  const unlimited = await connections.check('openrouter');
  assert.equal(unlimited.lastCheck.limitUsd, null);
  assert.match(unlimited.lastCheck.message, /no spending limit/);
  await assert.rejects(connections.check('other'), /Unknown API connection/);
});

test('an OpenRouter phase reserves an agentic allowance; reported cost replaces the estimate', () => {
  const rows = [];
  const store = {
    all: () => rows,
    where: () => [],
    get: (_t, id) => {
      const row = rows.find(r => r.id === id);
      if (!row) throw Error('Record not found.');
      return row;
    },
    put: (_t, row) => {
      rows.splice(0, rows.length, row);
      return row;
    }
  };
  const billing = createBilling(store);
  billing.saveRates({ rates: [{ model: 'vendor/model-1', inputUsd: 1, outputUsd: 4 }] });
  const quote = billing.quote({
    provider: 'openrouter',
    model: 'vendor/model-1',
    prompt: 'short',
    ticket: { id: 't', budgetUsd: 5 }
  });
  assert.equal(quote.agentic, true);
  assert.equal(quote.inputTokenAllowance, agenticAllowance.inputTokens);
  assert.equal(quote.reservationUsd, (1_500_000 * 1 + 60_000 * 4) / 1e6);
  assert.equal(quote.affordable, true);
  const single = billing.quote({ provider: 'deepseek', model: 'vendor/model-1', prompt: 'short', ticket: { id: 't' } });
  assert.equal(single.agentic, undefined);
  const run = billing.finish({
    provider: 'openrouter',
    billing: { rate: quote.rate, accountedUsd: quote.reservationUsd, uncertain: true },
    events: [{ type: 'usage', usage: { prompt_tokens: 1000, completion_tokens: 100, cost: 0.0123 } }]
  });
  assert.equal(run.billing.accountedUsd, 0.0123);
  assert.equal(run.billing.costEstimated, false);
  assert.equal(run.billing.uncertain, false);
});

test('OpenRouter work uses Codex with OpenRouter as its model provider and keeps the key out of shell commands', () => {
  const args = openRouterCodexConfig();
  const values = args.filter((_, i) => i % 2 === 1);
  assert.ok(args.filter((_, i) => i % 2 === 0).every(flag => flag === '-c'));
  assert.ok(values.includes('model_provider="openrouter"'));
  assert.ok(values.includes('model_providers.openrouter.base_url="https://openrouter.ai/api/v1"'));
  assert.ok(values.includes('model_providers.openrouter.env_key="PEYTON_OPENROUTER_API_KEY"'));
  assert.ok(values.includes('shell_environment_policy.exclude=["PEYTON_OPENROUTER_API_KEY"]'));
  assert.ok(!values.some(value => value.includes('forced_login_method')));
  assert.equal(
    withoutCredentials({ OPENROUTER_API_KEY: 'x', PEYTON_OPENROUTER_API_KEY: 'y' }).OPENROUTER_API_KEY,
    undefined
  );
});

test('an OpenRouter review is one direct JSON call that opts out of providers that train on prompts', async t => {
  const original = globalThis.fetch;
  t.after(() => (globalThis.fetch = original));
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body), headers: options.headers });
    return new Response(
      JSON.stringify({
        choices: [{ finish_reason: 'stop', message: { content: '{"verdict":"approve"}' } }],
        usage: { prompt_tokens: 10, completion_tokens: 2, cost: 0.001 }
      }),
      { status: 200 }
    );
  };
  const events = [];
  const result = await runOpenRouter({
    run: { type: 'review', provider: 'openrouter', model: 'vendor/reviewer' },
    prompt: 'Review this',
    signal: new AbortController().signal,
    onEvent: event => events.push(event),
    credentials: { apiKey: 'or-secret', model: 'vendor/default' }
  });
  assert.deepEqual(result, { verdict: 'approve' });
  assert.equal(calls[0].url, 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(calls[0].body.model, 'vendor/reviewer');
  assert.deepEqual(calls[0].body.provider, { data_collection: 'deny', require_parameters: true });
  assert.equal(calls[0].headers.Authorization, 'Bearer or-secret');
  assert.equal(events.find(e => e.type === 'usage').usage.cost, 0.001);
  await assert.rejects(
    runOpenRouter({ run: { type: 'review' }, prompt: '', signal: new AbortController().signal, onEvent() {} }),
    /Connect OpenRouter/
  );
});
