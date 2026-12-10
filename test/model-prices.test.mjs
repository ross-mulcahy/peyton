import test from 'node:test';
import assert from 'node:assert/strict';
import { parseOpenRouterModels, parseDeepSeekPricing, createPriceSource } from '../lib/model-prices.mjs';
import { createBilling } from '../lib/billing.mjs';

const openRouterBody = {
  data: [
    { id: 'vendor/model-1', pricing: { prompt: '0.000003', completion: '0.000015', input_cache_read: '0.0000003' } },
    { id: 'vendor/free', pricing: { prompt: '0', completion: '0' } },
    { id: 'openrouter/auto', pricing: { prompt: '-1', completion: '-1' } },
    { id: 'vendor/broken', pricing: { prompt: 'n/a', completion: '0.00001' } },
    { id: 'vendor/no-cache', pricing: { prompt: '0.0000001', completion: '0.0000004', input_cache_read: '0' } }
  ]
};
// Shaped like DeepSeek's published Models & Pricing table: one column per model, peak and off-peak in the cells.
const deepSeekMarkdown = `
# Models & Pricing

| MODEL | | deepseek-flash | deepseek-v4-pro |
| --- | --- | --- | --- |
| MODEL VERSION | | DeepSeek-V4.1-Flash-1017 | DeepSeek-V4-Pro-0813 |
| CONTEXT LENGTH | | 1M | 1M |
| PRICING (1) | 1M INPUT TOKENS (CACHE HIT) | $0.003 (off-peak) / $0.006 | $0.022 / $0.044 |
| | 1M INPUT TOKENS (CACHE MISS) | $0.15 / $0.30 | $0.66 / $1.32 |
| | 1M OUTPUT TOKENS | $0.60 / $1.20 | $1.98 / $3.96 |
`;

test('OpenRouter list prices become per-million rates; free, variable and malformed entries are skipped', () => {
  const prices = parseOpenRouterModels(openRouterBody);
  assert.deepEqual(prices.get('vendor/model-1'), { inputUsd: 3, outputUsd: 15, cacheInputUsd: 0.3 });
  assert.deepEqual(prices.get('vendor/no-cache'), { inputUsd: 0.1, outputUsd: 0.4 });
  for (const id of ['vendor/free', 'openrouter/auto', 'vendor/broken']) assert.equal(prices.has(id), false);
  assert.equal(parseOpenRouterModels({}).size, 0);
});

test('DeepSeek prices are read at the peak rate, and an unreadable page yields nothing', () => {
  const prices = parseDeepSeekPricing(deepSeekMarkdown);
  assert.deepEqual(prices.get('deepseek-flash'), { inputUsd: 0.3, outputUsd: 1.2, cacheInputUsd: 0.006 });
  assert.deepEqual(prices.get('deepseek-v4-pro'), { inputUsd: 1.32, outputUsd: 3.96, cacheInputUsd: 0.044 });
  assert.equal(parseDeepSeekPricing('# Pricing\nCall us.').size, 0);
  assert.equal(parseDeepSeekPricing(deepSeekMarkdown.replace(/\| \| 1M OUTPUT TOKENS.*\n/, '')).size, 0);
});

test('the price source caches each catalog, and never throws', async () => {
  let calls = 0;
  const source = createPriceSource({
    fetchImpl: async url => {
      calls++;
      return url.includes('openrouter')
        ? new Response(JSON.stringify(openRouterBody))
        : new Response(deepSeekMarkdown, { status: 200 });
    }
  });
  assert.deepEqual((await source.lookup('openrouter', 'vendor/model-1')).rate.inputUsd, 3);
  assert.equal((await source.lookup('openrouter', 'vendor/model-2')).rate, null);
  assert.equal((await source.lookup('deepseek', 'deepseek-flash')).rate.outputUsd, 1.2);
  assert.equal(calls, 2);
  const offline = createPriceSource({ fetchImpl: null });
  assert.match((await offline.lookup('openrouter', 'vendor/model-1')).reason, /off/);
  const failing = createPriceSource({
    fetchImpl: async () => {
      throw new Error('network');
    }
  });
  assert.match((await failing.lookup('deepseek', 'deepseek-flash')).reason, /Could not reach/);
});

test('fetched prices apply at once unless they rise more than 25%, which blocks paid work until confirmed', () => {
  let saved = null;
  const store = {
    get: () => {
      if (!saved) throw new Error('Record not found.');
      return saved;
    },
    put: (_t, row) => (saved = row),
    where: () => []
  };
  const billing = createBilling(store);
  const source = { source: 'openrouter', url: 'https://openrouter.ai/api/v1/models' };
  assert.equal(billing.applyFetchedRate('vendor/m', { inputUsd: 1, outputUsd: 4 }, source).status, 'added');
  assert.equal(billing.quote({ provider: 'deepseek', model: 'vendor/m', prompt: 'x' }).rate.inputUsd, 1);
  assert.equal(billing.applyFetchedRate('vendor/m', { inputUsd: 1, outputUsd: 4 }, source).status, 'unchanged');
  assert.equal(billing.applyFetchedRate('vendor/m', { inputUsd: 1.2, outputUsd: 3 }, source).status, 'updated');
  const pending = billing.applyFetchedRate('vendor/m', { inputUsd: 2, outputUsd: 3 }, source);
  assert.equal(pending.status, 'increase_pending');
  assert.equal(billing.rates()[0].inputUsd, 1.2, 'the confirmed price stays');
  assert.throws(() => billing.quote({ provider: 'deepseek', model: 'vendor/m', prompt: 'x' }), /rose by more than 25%/);
  billing.saveRates({ rates: [{ model: 'vendor/m', inputUsd: 2, outputUsd: 3 }] });
  assert.equal(billing.rates()[0].pendingIncrease, undefined);
  assert.equal(billing.rates()[0].source, 'owner');
  assert.equal(billing.quote({ provider: 'deepseek', model: 'vendor/m', prompt: 'x' }).rate.inputUsd, 2);
});

test('the refresh route fetches every known paid model and reports what changed', async t => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createApp } = await import('../server.mjs');
  const directory = await mkdtemp(join(tmpdir(), 'peyton-prices-'));
  const app = createApp({
    dataDir: directory,
    checkCodex: async () => ({ available: true, message: 'Test adapter' }),
    getModels: async () => [],
    priceOptions: {
      fetchImpl: async url =>
        url.includes('openrouter') ? new Response(JSON.stringify(openRouterBody)) : new Response(deepSeekMarkdown)
    }
  });
  t.after(async () => {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  const state = await (await fetch(`${origin}/api/state`)).json();
  const post = async (path, body) => {
    const response = await fetch(origin + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Peyton-Token': state.csrf },
      body: JSON.stringify(body)
    });
    return { status: response.status, data: await response.json() };
  };
  assert.equal(
    (await post('/api/billing/rates', { rates: [{ model: 'vendor/model-1', inputUsd: 1, outputUsd: 15 }] })).status,
    200
  );
  const { status, data } = await post('/api/billing/rates/refresh', {});
  assert.equal(status, 200);
  const row = data.results.find(r => r.model === 'vendor/model-1');
  assert.equal(row.provider, 'openrouter');
  assert.equal(row.status, 'increase_pending', 'a tripled price waits for the owner');
  assert.equal(data.rates.find(r => r.model === 'vendor/model-1').inputUsd, 1);
});

test('DeepSeek model columns keep their price when the page adds a footnote marker', () => {
  for (const marker of ['(1)', ' (2)', '[1]', '¹', '<sup>1</sup>', '*', '^1']) {
    const page = deepSeekMarkdown.replace('| deepseek-flash |', `| deepseek-flash${marker} |`);
    const prices = parseDeepSeekPricing(page);
    assert.deepEqual(prices.get('deepseek-flash'), { inputUsd: 0.3, outputUsd: 1.2, cacheInputUsd: 0.006 }, marker);
    assert.equal(prices.get('deepseek-v4-pro').outputUsd, 3.96, marker);
  }
  const wrapped = deepSeekMarkdown.replace('| deepseek-v4-pro |', '| `deepseek-v4-pro`(1) |');
  assert.equal(parseDeepSeekPricing(wrapped).get('deepseek-v4-pro').inputUsd, 1.32);
});
