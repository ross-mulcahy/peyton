// Current model prices from the providers' own published sources, so the owner need not copy them by hand.
//
// OpenRouter: the public model list (GET /api/v1/models), USD per token for every model it serves.
// DeepSeek: no price API; its Models & Pricing page is published as Markdown. The parser is strict: anything it
// cannot read with certainty returns nothing, and the owner confirms that price by hand as before.
// Codex runs on the ChatGPT subscription and has no per-token price.
//
// All prices returned are USD per million tokens. Where a provider has peak and off-peak rates, the higher one is
// used, matching Peyton's rule of reserving at the highest applicable rate.

export const priceSources = Object.freeze({
  openrouter: { label: 'OpenRouter model list', url: 'https://openrouter.ai/api/v1/models' },
  deepseek: { label: 'DeepSeek Models & Pricing', url: 'https://api-docs.deepseek.com/quick_start/pricing.md' }
});
const CATALOG_TTL_MS = 6 * 3600_000;
const MAX_PER_MILLION = 1000;

const perMillion = value => {
  const n = typeof value === 'string' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? Math.round(n * 1e6 * 1e6) / 1e6 : null;
};
const sane = rate =>
  rate.inputUsd > 0 &&
  rate.outputUsd > 0 &&
  rate.inputUsd <= MAX_PER_MILLION &&
  rate.outputUsd <= MAX_PER_MILLION &&
  (rate.cacheInputUsd === undefined || rate.cacheInputUsd <= rate.inputUsd);

/** @returns {Map<string, {inputUsd: number, outputUsd: number, cacheInputUsd?: number}>} */
export function parseOpenRouterModels(body) {
  const prices = new Map();
  for (const model of Array.isArray(body?.data) ? body.data : []) {
    if (typeof model?.id !== 'string' || !model.pricing) continue;
    const inputUsd = perMillion(model.pricing.prompt),
      outputUsd = perMillion(model.pricing.completion),
      cacheInputUsd = perMillion(model.pricing.input_cache_read);
    // Variable-priced routers report -1 and free models 0: neither can be reserved against.
    if (inputUsd === null || outputUsd === null) continue;
    const rate = { inputUsd, outputUsd, ...(cacheInputUsd !== null && cacheInputUsd > 0 ? { cacheInputUsd } : {}) };
    if (sane(rate)) prices.set(model.id, rate);
  }
  return prices;
}

// A pipe table with one column per model: a row naming the model IDs, then rows for cache-hit input, cache-miss
// input and output. A cell may carry several dollar amounts (peak and off-peak); the highest is kept.
/** @returns {Map<string, {inputUsd: number, outputUsd: number, cacheInputUsd?: number}>} */
export function parseDeepSeekPricing(markdown) {
  const rows = String(markdown ?? '')
    .split('\n')
    .filter(line => line.trim().startsWith('|'))
    .map(line =>
      line
        .trim()
        .replace(/^\||\|$/g, '')
        .split('|')
        .map(cell => cell.trim())
    );
  // A model cell may carry a footnote marker, as DeepSeek's page does: `deepseek-flash(1)`, [1], ¹, *, <sup>1</sup>.
  const modelId = cell => {
    const text = String(cell)
      .replace(/<[^>]*>/g, ' ')
      .replace(/[`*_]/g, ' ')
      .trim();
    const match =
      /^(deepseek-[a-z0-9.-]*[a-z0-9])\s*(?:\(\s*\w{1,3}\s*\)|\[\s*\w{1,3}\s*\]|\^\w{1,3}|[\u00b9\u00b2\u00b3\u2070-\u2079\u2020\u2021]+|\d)?$/i.exec(
        text
      );
    return match ? match[1].toLowerCase() : null;
  };
  const header = rows.find(cells => cells.some(cell => modelId(cell)));
  if (!header) return new Map();
  const columns = header.map((cell, index) => ({ model: modelId(cell), index })).filter(c => c.model);
  const kind = cells => {
    const label = cells.slice(0, columns[0].index).join(' ').toLowerCase();
    if (/cache\s*hit/.test(label)) return 'cacheInputUsd';
    if (/cache\s*miss/.test(label)) return 'inputUsd';
    if (/output/.test(label)) return 'outputUsd';
    return null;
  };
  /** @type {Map<string, {inputUsd?: number, outputUsd?: number, cacheInputUsd?: number}>} */
  const found = new Map(columns.map(c => [c.model, {}]));
  for (const cells of rows) {
    const field = kind(cells);
    if (!field) continue;
    for (const { model, index } of columns) {
      const amounts = [...String(cells[index] ?? '').matchAll(/\$\s*(\d+(?:\.\d+)?)/g)].map(m => Number(m[1]));
      if (!amounts.length) continue;
      const entry = found.get(model);
      entry[field] = Math.max(entry[field] ?? 0, ...amounts);
    }
  }
  const prices = new Map();
  for (const [model, rate] of found)
    if (rate.inputUsd && rate.outputUsd && sane(rate))
      prices.set(model, {
        inputUsd: rate.inputUsd,
        outputUsd: rate.outputUsd,
        ...(rate.cacheInputUsd ? { cacheInputUsd: rate.cacheInputUsd } : {})
      });
  return prices;
}

/**
 * Fetches and caches each provider's catalog. lookup never throws: it returns null with a reason instead, so a
 * network failure falls back to the confirmed price the owner already has.
 * @param {{ fetchImpl?: typeof fetch | null, now?: () => number }} [options]
 */
export function createPriceSource({ fetchImpl = fetch, now = Date.now } = {}) {
  const catalogs = new Map();
  async function catalog(provider) {
    if (!fetchImpl) return { prices: new Map(), error: 'Automatic price fetching is off.' };
    const cached = catalogs.get(provider);
    if (cached && now() - cached.at < CATALOG_TTL_MS) return cached;
    const source = priceSources[provider];
    if (!source) return { prices: new Map(), error: 'No published price source for this provider.' };
    try {
      const response = await fetchImpl(source.url, { signal: AbortSignal.timeout(10000) });
      if (!response.ok) return { prices: new Map(), error: `${source.label} returned HTTP ${response.status}.` };
      const prices =
        provider === 'openrouter'
          ? parseOpenRouterModels(await response.json())
          : parseDeepSeekPricing(await response.text());
      if (!prices.size) return { prices, error: `Could not read prices from ${source.label}.` };
      const value = { prices, at: now() };
      catalogs.set(provider, value);
      return value;
    } catch {
      return { prices: new Map(), error: `Could not reach ${source.label}.` };
    }
  }
  /** @param {string} provider @param {string} model */
  async function lookup(provider, model) {
    const result = await catalog(provider);
    const rate = result.prices.get(provider === 'deepseek' ? model.toLowerCase() : model);
    if (rate) return { rate, source: provider, url: priceSources[provider].url };
    return {
      rate: null,
      reason: result.error || `${priceSources[provider]?.label ?? provider} lists no price for ${model}.`
    };
  }
  return { lookup };
}
