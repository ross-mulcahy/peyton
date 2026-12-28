// One contract for every model backend Peyton can hand a run to.
//
// A provider pairs a `run(request)` function with what it can do. Callers ask
// about capabilities (`localFiles`, `images`, ...) instead of comparing
// provider names, so adding a backend (Claude Agent SDK, a DeepSeek adapter
// with tools) means adding an entry here rather than editing every branch.
//
// request: { run, prompt, directory, artifactDir, signal, onEvent, images, credentials }
// run(request) resolves to the provider's raw structured result; callers validate it.
// onEvent receives activity: { type, text, ... }. A provider that keeps a
// resumable conversation reports its id once as { type: 'session', text: id }.

/**
 * @typedef {object} ProviderCapabilities
 * @property {string} label            Name shown to the owner.
 * @property {boolean} localFiles      Reads and (when allowed) edits the project folder in a sandbox.
 * @property {boolean} commandLog      Reports each command it runs, so claimed commands can be checked.
 * @property {boolean} [toolLoop]     Peyton mediates tools and caps API calls for edit grants.
 * @property {boolean} images          Accepts ticket screenshots as images rather than captions.
 * @property {boolean} reasoningEffort Honours a reasoning effort setting.
 * @property {boolean} sessions        Reports a session id that a later run could resume.
 * @property {'subscription' | 'metered'} billing How calls are paid for.
 */

/** @type {Record<string, ProviderCapabilities>} */
export const providerCapabilities = Object.freeze({
  codex: Object.freeze({
    label: 'Codex',
    localFiles: true,
    commandLog: true,
    images: true,
    reasoningEffort: true,
    sessions: true,
    billing: 'subscription'
  }),
  deepseek: Object.freeze({
    label: 'DeepSeek',
    localFiles: false,
    commandLog: false,
    images: false,
    reasoningEffort: false,
    sessions: false,
    billing: 'metered'
  }),
  // Any OpenRouter model, paid per token with the owner's OpenRouter key. Work runs in the Codex harness and
  // sandbox (files, commands, sessions) with OpenRouter as Codex's model provider; independent reviews are one
  // direct chat call, like DeepSeek.
  openrouter: Object.freeze({
    label: 'OpenRouter',
    localFiles: true,
    commandLog: true,
    images: false,
    reasoningEffort: true,
    sessions: true,
    billing: 'metered'
  }),
  anthropic: Object.freeze({
    label: 'Anthropic',
    localFiles: true,
    commandLog: true,
    toolLoop: true,
    images: false,
    reasoningEffort: false,
    sessions: false,
    billing: 'metered'
  })
});

/** Every worker provider id, in display order. */
export const workerProviders = Object.freeze(Object.keys(providerCapabilities));
/** Providers called with an API key and paid per token: each needs confirmed prices, a budget and approval. */
export const meteredProviders = Object.freeze(
  workerProviders.filter(id => providerCapabilities[id].billing === 'metered')
);

const none = Object.freeze({
  label: 'Unassigned',
  localFiles: false,
  commandLog: false,
  images: false,
  reasoningEffort: false,
  sessions: false,
  billing: 'subscription'
});

/**
 * Capabilities of a provider id; an unknown or missing id can do nothing.
 * @param {string | null | undefined} id
 * @returns {ProviderCapabilities}
 */
export const capabilities = id => providerCapabilities[id] ?? none;

// External agent harnesses may make multiple calls outside Peyton's control.
// Only direct API providers can consume a bounded standing allowance.
export function supportsBoundedApi(provider) {
  const worker = capabilities(provider);
  return meteredProviders.includes(provider) && (!worker.localFiles || worker.toolLoop === true);
}

/**
 * Builds the provider registry from worker functions, keyed by provider id.
 * Tests and the outcome benchmark pass their own worker functions here.
 * @param {Record<string, (request: any) => Promise<any>>} workers
 * @param {Record<string, () => Promise<{ available: boolean }>>} [readiness]
 */
export function createProviders(workers, readiness = {}) {
  const get = id => {
    const run = workers[id];
    if (typeof run !== 'function')
      throw Object.assign(new Error(`No worker is configured for ${id}.`), { status: 400 });
    return { id, run, ...capabilities(id), ...(readiness[id] ? { readiness: readiness[id] } : {}) };
  };
  return { get, capabilities, readiness: id => readiness[id], ids: () => Object.keys(workers) };
}
