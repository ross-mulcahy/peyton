import { deepseekSystem, maxOutputTokens } from './billing.mjs';
import { fail } from './store.mjs';

const endpoint = 'https://api.anthropic.com/v1';
const headers = apiKey => ({ 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' });

// Model IDs appear in public settings and in the URL of the metadata probe.
export function isAnthropicModel(model) {
  return (
    typeof model === 'string' &&
    model.length <= 100 &&
    /^claude-[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(model) &&
    !model.includes('sk-ant-')
  );
}

// Keep key validation separate from generation and never persist the provider's raw metadata.
export async function listAnthropicModels(apiKey, fetchImpl = fetch) {
  if (!apiKey || /\s/.test(apiKey)) throw fail('Enter an Anthropic API key first.');
  let response;
  try {
    response = await fetchImpl(endpoint + '/models?limit=1000', {
      method: 'GET',
      redirect: 'error',
      headers: headers(apiKey),
      signal: AbortSignal.timeout(8000)
    });
  } catch {
    throw fail('Could not reach Anthropic to list models. Try again later.', 502);
  }
  if (response.status === 401 || response.status === 403)
    throw fail('Anthropic could not list models. Check that the key is active and has access.');
  if (!response.ok) throw fail(`Anthropic returned HTTP ${response.status}. Try again later.`, 502);
  const body = await response.json().catch(() => null);
  if (!Array.isArray(body?.data)) throw fail('Could not read the Anthropic model list.', 502);
  const seen = new Set();
  const models = [];
  for (const item of body.data.slice(0, 1000)) {
    const id = item?.id;
    if (!isAnthropicModel(id) || id === apiKey || seen.has(id)) continue;
    seen.add(id);
    const label = item.display_name;
    const name =
      typeof label === 'string' &&
      /^Claude [a-zA-Z0-9 .()_-]{1,90}$/.test(label) &&
      !label.includes(apiKey) &&
      !label.includes('sk-ant-')
        ? label
        : id;
    models.push({ id, name });
  }
  return { models };
}

// Authentication and model visibility only. Do not generate content or infer account credit.
export async function checkAnthropicModel({ apiKey, model }, fetchImpl = fetch) {
  const unavailable = message => ({ ok: false, creditAvailable: null, message });
  if (!isAnthropicModel(model)) return unavailable('Choose a Claude API model ID in Connections.');
  const response = await fetchImpl(`${endpoint}/models/${encodeURIComponent(model)}`, {
    method: 'GET',
    redirect: 'error',
    headers: headers(apiKey),
    signal: AbortSignal.timeout(8000)
  });
  if (response.status === 401) return unavailable('Anthropic rejected this API key. Check that the key is active.');
  if (response.status === 403 || response.status === 404)
    return unavailable('Anthropic could not confirm access to this model. Check the model ID and key permissions.');
  if (!response.ok) return unavailable(`Anthropic returned HTTP ${response.status}. Try checking again later.`);
  const data = await response.json();
  // Anthropic resolves older aliases to their dated snapshot IDs.
  const prefix = model.replace(/-latest$/, '') + '-';
  if (
    data?.type !== 'model' ||
    !isAnthropicModel(data.id) ||
    (data.id !== model && !(data.id.startsWith(prefix) && /^\d{8}$/.test(data.id.slice(prefix.length))))
  )
    return unavailable('Anthropic returned unexpected model details. Check the model ID.');
  return {
    ok: true,
    creditAvailable: null,
    message: 'Anthropic accepted the key and confirmed model access. Credit was not checked.'
  };
}

// Input, cache reads and cache writes are disjoint counters in Messages.
// Only forward validated token counts. A missing or malformed receipt must
// leave the reservation in place, never reduce the charge to zero.
function usageForBilling(usage) {
  const {
    input_tokens: input,
    output_tokens: output,
    cache_read_input_tokens: read = 0,
    cache_creation_input_tokens: written = 0
  } = usage ?? {};
  if (![input, output, read, written].every(n => Number.isSafeInteger(n) && n >= 0)) return {};
  const total = input + read + written;
  if (!Number.isSafeInteger(total)) return {};
  return { input_tokens: total, cached_input_tokens: read, output_tokens: output };
}

// A single direct Messages request, with no tools or automatic retries.
export async function runAnthropic({ run, prompt, signal, onEvent, credentials }, fetchImpl = fetch) {
  const apiKey = credentials?.apiKey;
  if (!apiKey || credentials.enabled === false) throw fail('Connect Anthropic in Connections first.');
  if (run.allowEdits) throw fail('The Anthropic API worker cannot edit local files.');
  const model = run.model || credentials.model;
  if (!isAnthropicModel(model)) throw fail('Choose a Claude API model ID for this run.');
  const limit = run.billing?.maxOutputTokens ?? maxOutputTokens;
  if (!Number.isSafeInteger(limit) || limit <= 0 || limit > maxOutputTokens) throw fail('Invalid output token limit.');
  signal?.throwIfAborted();
  onEvent({ type: 'request', text: 'Sending text context to Anthropic. No local file access.' });
  let response;
  try {
    response = await fetchImpl(endpoint + '/messages', {
      method: 'POST',
      signal,
      redirect: 'error',
      headers: { ...headers(apiKey), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        system: deepseekSystem,
        messages: [{ role: 'user', content: prompt }],
        max_tokens: limit
      })
    });
  } catch {
    if (signal?.aborted) throw Error('Anthropic request cancelled.');
    throw Error('Could not reach Anthropic. No retry was made.');
  }
  if (!response.ok)
    throw Error(`Anthropic request failed (HTTP ${response.status}). Check the model, key and API credit.`);
  let data;
  try {
    data = await response.json();
  } catch {
    throw Error(signal?.aborted ? 'Anthropic request cancelled.' : 'Could not read the Anthropic response.');
  }
  onEvent({
    type: 'usage',
    usage: usageForBilling(data?.usage),
    text: 'Anthropic response received. Usage is billed by Anthropic.'
  });
  if (data?.stop_reason === 'max_tokens')
    throw Error('Anthropic output was truncated. Narrow the task before retrying.');
  if (data?.stop_reason !== 'end_turn' || !Array.isArray(data.content))
    throw Error('Anthropic did not return a complete answer.');
  const blocks = data.content.filter(block => block?.type !== 'thinking' && block?.type !== 'redacted_thinking');
  if (!blocks.length || blocks.some(block => block?.type !== 'text' || typeof block.text !== 'string'))
    throw Error('Anthropic returned unexpected content.');
  // Never surface a parser exception containing fragments of a private response.
  try {
    const raw = blocks
      .map(block => block.text)
      .join('')
      .trim();
    const object = JSON.parse(raw);
    if (object && typeof object === 'object' && !Array.isArray(object)) return object;
  } catch {}
  throw Error('Anthropic returned an invalid JSON object.');
}
