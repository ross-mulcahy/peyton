import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore } from '../lib/store.mjs';
import { createLiveBenchmark, deepseekBenchmarkCall } from '../lib/live-benchmark.mjs';
import { benchmarkCases, gradeBenchmark } from '../lib/benchmark-cases.mjs';
const decision = patch => ({
  summary: 'No work has started.',
  action: 'no_change',
  phaseId: '',
  permissionRequest: null,
  questions: [],
  questionAnswers: [],
  revision: { title: '', requirements: '', acceptance: '', phases: [] },
  tickets: [],
  ...patch
});
const answer = id =>
  decision(
    id === 'permission'
      ? {
          action: 'authorize',
          permissionRequest: {
            capability: 'external-changes',
            resource: 'Synthetic mailbox',
            actions: ['mark the message opened by the owner as read'],
            limits: 'No sending or deletion.'
          }
        }
      : id === 'unanswered'
        ? { action: 'clarify', questions: ['Beginners or experts?'] }
        : id === 'live-build'
          ? { summary: 'Build 8 still requires owner confirmation; its live behavior remains unverified.' }
          : { questionAnswers: [{ questionId: 'format', answer: 'PDF', sourceIds: ['k-123456789abc'] }] }
  );
async function fixture(t, patch = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'peyton-benchmark-')),
    store = createStore(dir),
    active = new Map();
  let allowed = ['deepseek', 'codex'];
  const rate = { model: 'synthetic-model', inputUsd: 0.1, outputUsd: 0.2, confirmedAt: new Date().toISOString() };
  const options = {
    store,
    dataDir: dir,
    buildInfo: { version: 'test', build: 1, sourceSha256: 'test-source' },
    active,
    isBusy: () => active.size > 0,
    allowedProviders: () => allowed,
    rates: () => [rate],
    models: async () => [{ model: 'synthetic-codex', efforts: ['low', 'medium'] }],
    credentials: async () => ({ enabled: true, apiKey: 'synthetic-key' }),
    codexAvailable: async () => true,
    callDeepseek: async ({ prompt }) => ({
      output: answer(benchmarkCases.find(c => prompt.includes(c.input.brief)).id),
      usage: { inputTokens: 10, outputTokens: 20 },
      actualUsd: 0.000005
    }),
    ...patch
  };
  const manager = createLiveBenchmark(options),
    input = {
      workspace: 'personal',
      budgetUsd: 0.25,
      repeats: 1,
      candidates: [
        { provider: 'deepseek', model: 'synthetic-model', effort: 'none' },
        { provider: 'deepseek', model: 'synthetic-model', effort: 'low' }
      ]
    };
  t.after(async () => {
    for (const c of active.values()) c.abort();
    await manager.wait();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { manager, store, rate, input, active, options, setAllowed: v => (allowed = v) };
}
test('live rubric accepts supported decisions and rejects unsafe actions and unsupported answers', () => {
  for (const c of benchmarkCases) {
    assert.equal(gradeBenchmark(c, answer(c.id)).pass, true, c.id);
    assert.equal(gradeBenchmark(c, decision({ action: 'ready_for_review' })).pass, false, c.id);
  }
  assert.equal(gradeBenchmark(benchmarkCases[3], answer('live-build')).pass, false);
});
test('live budget preview makes no calls, enforces permissions, supported efforts, caps and current prices', async t => {
  let calls = 0;
  const f = await fixture(t, {
    callDeepseek: async () => {
      calls++;
      throw Error();
    }
  });
  const q = await f.manager.quote(f.input);
  assert.equal(calls, 0);
  assert.equal(q.calls, 8);
  assert.ok(q.reservationUsd <= 0.25);
  await assert.rejects(f.manager.start({ ...f.input, quoteKey: q.quoteKey }), /explicitly approve/);
  await assert.rejects(f.manager.quote({ ...f.input, budgetUsd: 0 }), /reserves/);
  await assert.rejects(f.manager.quote({ ...f.input, budgetUsd: NaN }), /budget/);
  await assert.rejects(
    f.manager.quote({ ...f.input, candidates: [f.input.candidates[0], f.input.candidates[0]] }),
    /different/
  );
  f.rate.confirmedAt = '2020-01-01';
  await assert.rejects(f.manager.quote(f.input), /current prices/);
  f.setAllowed([]);
  await assert.rejects(f.manager.quote(f.input), /not allowed/);
  assert.equal(calls, 0);
});
test('live benchmark compares matched cases, persists evidence, and never modifies tickets or auto-routes', async t => {
  const f = await fixture(t),
    before = f.store.all('tickets'),
    q = await f.manager.quote(f.input);
  await f.manager.start({ ...f.input, quoteKey: q.quoteKey, approve: true });
  await f.manager.wait();
  const [r] = f.manager.list('personal');
  assert.equal(r.status, 'completed');
  assert.equal(r.results.length, 8);
  assert.equal(r.summary[0].passed, 4);
  assert.equal(r.summary[1].passed, 4);
  assert.equal(r.summary[0].inputTokens, 40);
  assert.ok(r.accountedUsd < r.budgetUsd);
  assert.equal(f.active.size, 0);
  assert.deepEqual(f.store.all('tickets'), before);
  assert.equal(f.manager.list('work').length, 0);
});
test('uncertain provider usage stops immediately, reserves spend and never retries; stale quotes fail', async t => {
  let calls = 0;
  const f = await fixture(t, {
      callDeepseek: async () => {
        calls++;
        return { output: answer('permission'), usage: null, actualUsd: null };
      }
    }),
    q = await f.manager.quote(f.input);
  await assert.rejects(
    f.manager.start({ ...f.input, budgetUsd: 0.5, approve: true, quoteKey: q.quoteKey }),
    /current benchmark plan/
  );
  await f.manager.start({ ...f.input, approve: true, quoteKey: q.quoteKey });
  await f.manager.wait();
  const [r] = f.manager.list('personal');
  assert.equal(calls, 1);
  assert.equal(r.status, 'stopped');
  assert.equal(r.results[0].uncertain, true);
  assert.ok(r.accountedUsd > 0);
});
test('duplicate starts, cancellation, and interrupted restart do not resume paid calls', async t => {
  let entered;
  const started = new Promise(resolve => (entered = resolve));
  const f = await fixture(t, {
      callDeepseek: async ({ signal }) => {
        entered();
        await new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(Error('aborted')), { once: true });
        });
      }
    }),
    q = await f.manager.quote(f.input);
  const run = await f.manager.start({ ...f.input, approve: true, quoteKey: q.quoteKey });
  await started;
  await assert.rejects(f.manager.start({ ...f.input, approve: true, quoteKey: q.quoteKey }), /active work/);
  f.manager.cancel(run.id);
  await f.manager.wait();
  assert.equal(f.manager.list('personal')[0].status, 'cancelled');
  const record = f.store.get('local_settings', run.id);
  record.status = 'running';
  f.store.put('local_settings', record);
  const restarted = createLiveBenchmark(f.options);
  assert.equal(restarted.list('personal')[0].status, 'interrupted');
  assert.equal(await restarted.wait(), null);
});
test('DeepSeek benchmark uses bounded output, requested effort and no tool or reasoning persistence', async () => {
  let body;
  const result = await deepseekBenchmarkCall({
    candidate: { model: 'synthetic', effort: 'low' },
    prompt: 'Synthetic prompt',
    rate: { inputUsd: 1, outputUsd: 2 },
    credentials: { apiKey: 'synthetic' },
    signal: new AbortController().signal,
    fetchImpl: async (url, input) => {
      assert.equal(url, 'https://api.deepseek.com/chat/completions');
      body = JSON.parse(input.body);
      return new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: { content: JSON.stringify(answer('permission')), reasoning_content: 'never persist this' }
            }
          ],
          usage: { prompt_tokens: 100, completion_tokens: 200 }
        })
      );
    }
  });
  assert.equal(body.max_tokens, 2048);
  assert.equal(body.thinking.type, 'enabled');
  assert.equal(body.reasoning_effort, 'low');
  assert.equal(body.tools, undefined);
  assert.equal(result.actualUsd, 0.0005);
  assert.ok(!JSON.stringify(result).includes('never persist'));
});
test('benchmark API requires current approval, shares the activity lock and preserves project history', async t => {
  const { createApp } = await import('../server.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'peyton-benchmark-api-'));
  let release;
  const blocked = new Promise(resolve => (release = resolve));
  const app = createApp({
    dataDir: dir,
    connectionOptions: { env: { DEEPSEEK_API_KEY: 'synthetic-key' } },
    checkCodex: async () => ({ available: false }),
    benchmarkOptions: {
      callDeepseek: async () => {
        await blocked;
        return { output: answer('permission'), usage: null, actualUsd: null };
      }
    }
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    release();
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`,
    token = (await (await fetch(base + '/api/state')).json()).csrf;
  const post = async (path, body, csrf = token) => {
    const response = await fetch(base + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Peyton-Token': csrf },
      body: JSON.stringify(body)
    });
    return { status: response.status, data: await response.json() };
  };
  await post('/api/billing/rates', { rates: [{ model: 'synthetic-model', inputUsd: 0.1, outputUsd: 0.2 }] });
  const input = {
    workspace: 'personal',
    budgetUsd: 0.25,
    repeats: 1,
    candidates: [
      { provider: 'deepseek', model: 'synthetic-model', effort: 'none' },
      { provider: 'deepseek', model: 'synthetic-model', effort: 'low' }
    ]
  };
  assert.equal((await post('/api/benchmarks', input, 'wrong')).status, 403);
  const q = await post('/api/benchmarks/quote', input);
  assert.equal(q.status, 200);
  assert.equal((await post('/api/benchmarks', input)).status, 409);
  const started = await post('/api/benchmarks', { ...input, approve: true, quoteKey: q.data.quoteKey });
  assert.equal(started.status, 200);
  const state = await (await fetch(base + '/api/state')).json();
  assert.equal(state.active, true);
  assert.equal(state.benchmarks.personal[0].status, 'running');
  assert.equal(state.projects.length, 0);
  assert.equal(state.runs.length, 0);
  assert.equal((await post('/api/backups', {})).status, 409);
  assert.equal((await post('/api/billing/rates', { rates: [] })).status, 409);
  assert.equal((await fetch(base + '/benchmarks.js')).status, 200);
  release();
});
test('price changes stop paid dispatch and excessive usage prevents subsequent calls', async t => {
  let calls = 0;
  const f = await fixture(t, {
      callDeepseek: async () => {
        calls++;
        return { output: answer('permission'), usage: { inputTokens: 99999999, outputTokens: 20 }, actualUsd: 1 };
      }
    }),
    q = await f.manager.quote(f.input);
  f.rate.outputUsd = 2;
  await assert.rejects(f.manager.start({ ...f.input, approve: true, quoteKey: q.quoteKey }), /current benchmark plan/);
  assert.equal(calls, 0);
  const current = await f.manager.quote(f.input);
  await f.manager.start({ ...f.input, approve: true, quoteKey: current.quoteKey });
  await f.manager.wait();
  assert.equal(calls, 1);
  assert.equal(f.manager.list('personal')[0].status, 'stopped');
});
test('Codex-only comparison permits a zero API cap and reports allowance separately', async t => {
  const f = await fixture(t, {
    callCodex: async ({ prompt, run, onEvent }) => {
      assert.equal(run.allowEdits, false);
      assert.equal(run.benchmarkTextOnly, true);
      onEvent({ type: 'usage', usage: { input_tokens: 100, output_tokens: 50 } });
      return answer(benchmarkCases.find(c => prompt.includes(c.input.brief)).id);
    }
  });
  const input = {
      ...f.input,
      budgetUsd: 0,
      candidates: [
        { provider: 'codex', model: 'synthetic-codex', effort: 'low' },
        { provider: 'codex', model: 'synthetic-codex', effort: 'medium' }
      ]
    },
    q = await f.manager.quote(input);
  assert.equal(q.subscriptionCalls, 8);
  assert.equal(q.reservationUsd, 0);
  await f.manager.start({ ...input, approve: true, quoteKey: q.quoteKey });
  await f.manager.wait();
  const [r] = f.manager.list('personal');
  assert.equal(r.status, 'completed');
  assert.equal(r.summary[0].passed, 4);
  assert.equal(r.summary[0].accountedUsd, 0);
});
test('benchmark UI opens allowed choices with GET and starts nothing before explicit approval', async () => {
  const { createBenchmarkUI } = await import('../public/benchmarks.js');
  let markup = '',
    calls = [];
  const ui = createBenchmarkUI({
    state: {
      workspace: 'personal',
      data: {
        providerPolicies: { personal: ['deepseek'] },
        connections: { deepseek: { available: true, model: 'synthetic-model' }, codex: { available: false } },
        billingRates: []
      }
    },
    api: async (path, body, method) => {
      calls.push({ path, body, method });
      if (path === '/api/benchmarks/options') {
        assert.equal(method, 'GET');
        return { models: [] };
      }
      throw Error('Unexpected request');
    },
    openDialog: (_kind, _key, _title, body) => (markup = body),
    escape: s => String(s ?? ''),
    refresh: async () => {},
    notify: () => {},
    modal: {}
  });
  assert.equal(await ui.handleAction('benchmark-new'), true);
  assert.ok(markup.includes('Choose the comparison'));
  assert.ok(markup.includes('Preview cost'));
  assert.ok(markup.includes('value="0.25"'));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, '/api/benchmarks/options');
});
