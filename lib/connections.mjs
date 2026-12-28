import { readFile, writeFile, rename, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fail, text, now } from './store.mjs';
import { checkAnthropicModel, isAnthropicModel, listAnthropicModels } from './anthropic.mjs';

const fingerprint = key =>
  createHash('sha256')
    .update(key || '')
    .digest('hex');

export async function createConnections(directory, { env = process.env, fetchImpl = fetch } = {}) {
  const path = join(directory, 'connections.private.json');
  let saved = {};
  try {
    saved = JSON.parse(await readFile(path, 'utf8'));
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new Error('Invalid settings');
    await chmod(path, 0o600);
  } catch (error) {
    if (error.code !== 'ENOENT')
      throw new Error('Cannot read local connection settings. Your workspace records are unchanged.');
  }
  let writing = false;
  // API-key providers. Only legacy DeepSeek settings supply a default model.
  const vendors = {
    deepseek: {
      label: 'DeepSeek',
      envKey: 'DEEPSEEK_API_KEY',
      envModel: 'DEEPSEEK_MODEL',
      defaultModel: 'deepseek-flash',
      ready: 'API key configured · paid text-only calls'
    },
    openrouter: {
      label: 'OpenRouter',
      envKey: 'OPENROUTER_API_KEY',
      envModel: 'OPENROUTER_MODEL',
      defaultModel: '',
      ready: 'API key configured · paid calls to the model you choose'
    },
    anthropic: {
      label: 'Anthropic',
      envKey: 'ANTHROPIC_API_KEY',
      envModel: 'ANTHROPIC_MODEL',
      defaultModel: '',
      ready: 'API key configured · paid text and coding tasks',
      validateModel: isAnthropicModel,
      probeModel: checkAnthropicModel
    }
  };
  const vendor = provider => {
    const value = Object.hasOwn(vendors, provider) && vendors[provider];
    if (!value) throw fail('Unknown API connection.', 404);
    return value;
  };
  const validateModel = (provider, model) => {
    const validate = vendors[provider]?.validateModel;
    if (validate && !validate(model)) throw fail('Enter a Claude API model ID beginning with claude-.');
  };
  const checkFingerprint = (provider, config) =>
    fingerprint(vendor(provider).probeModel ? JSON.stringify([config.apiKey, config.model]) : config.apiKey);
  // Preserve the legacy DeepSeek default. Other API connections require explicit enablement.
  const privateConfig = (provider = 'deepseek') => {
    const v = vendor(provider),
      own = saved[provider],
      apiKey = own?.apiKey || env[v.envKey] || '',
      model = own?.model || env[v.envModel] || v.defaultModel;
    return {
      enabled: own?.enabled !== undefined ? own.enabled !== false : provider === 'deepseek',
      apiKey,
      model: model === apiKey || (v.validateModel && !v.validateModel(model)) ? '' : model,
      source: own?.apiKey ? 'Local settings' : env[v.envKey] ? 'Environment' : 'Not configured'
    };
  };
  const publicStatus = (provider = 'deepseek') => {
    const config = privateConfig(provider);
    const lastCheck = saved[provider]?.lastCheck;
    return {
      available: config.enabled && Boolean(config.apiKey) && Boolean(config.model),
      configured: Boolean(config.apiKey),
      enabled: config.enabled,
      model: config.model,
      source: config.source,
      message: !config.enabled
        ? 'Disabled in Peyton'
        : !config.apiKey
          ? 'Optional · follow the setup walkthrough'
          : !config.model
            ? 'Choose a default model'
            : vendor(provider).ready,
      lastCheck:
        lastCheck?.fingerprint === checkFingerprint(provider, config)
          ? {
              ok: lastCheck.ok,
              creditAvailable: lastCheck.creditAvailable,
              ...(lastCheck.limitUsd !== undefined ? { limitUsd: lastCheck.limitUsd } : {}),
              ...(lastCheck.limitRemainingUsd !== undefined ? { limitRemainingUsd: lastCheck.limitRemainingUsd } : {}),
              at: lastCheck.at,
              message: lastCheck.message
            }
          : null
    };
  };
  async function persist(next) {
    if (writing) throw fail('Connection settings are being saved. Try again in a moment.', 409);
    writing = true;
    try {
      const temporary = join(directory, `.connections-${randomUUID()}.tmp`);
      await writeFile(temporary, JSON.stringify(next, null, 2), { mode: 0o600, flag: 'wx' });
      await rename(temporary, path);
      saved = next;
    } finally {
      writing = false;
    }
  }
  async function save(input, provider = 'deepseek') {
    const v = vendor(provider);
    const current = privateConfig(provider);
    if (input.removeKey === true) {
      await persist({ ...saved, [provider]: { model: current.model, enabled: false } });
      return publicStatus(provider);
    }
    const apiKey = text(input.apiKey ?? '', 'API key', 1024);
    if (/\s/.test(apiKey)) throw fail('The API key must not contain spaces or line breaks.');
    const model = text(input.model ?? current.model, 'Model ID', 100, input.enabled !== false);
    if (/\s/.test(model)) throw fail('The model ID must not contain spaces.');
    if (model && (model === apiKey || model === current.apiKey)) throw fail('Use a model ID in the model field.');
    if (model) validateModel(provider, model);
    const { apiKey: savedKey, lastCheck: savedCheck, ...rest } = saved[provider] ?? {};
    const value = { ...rest, model, enabled: input.enabled !== false };
    if (apiKey) value.apiKey = apiKey;
    else if (savedKey) Object.assign(value, { apiKey: savedKey }, savedCheck ? { lastCheck: savedCheck } : {});
    if (value.enabled && !apiKey && !current.apiKey)
      throw fail(`Enter a ${v.label} API key before enabling the connection.`);
    await persist({ ...saved, [provider]: value });
    return publicStatus(provider);
  }
  // Authenticates the key without sending ticket content or requesting a generation.
  async function probe(provider, config) {
    const { label, probeModel } = vendor(provider);
    const { apiKey } = config;
    try {
      if (probeModel) return await probeModel(config, fetchImpl);
      const url =
        provider === 'openrouter' ? 'https://openrouter.ai/api/v1/key' : 'https://api.deepseek.com/user/balance';
      const response = await fetchImpl(url, {
        redirect: 'error',
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(8000)
      });
      if (response.status === 401 || response.status === 403)
        return {
          ok: false,
          creditAvailable: null,
          message: `${label} rejected this key. Check that you copied an active API key.`
        };
      if (!response.ok)
        return {
          ok: false,
          creditAvailable: null,
          message: `${label} returned HTTP ${response.status}. Try checking again later.`
        };
      const data = await response.json();
      if (provider === 'openrouter') {
        const key = data?.data;
        const usd = value => (typeof value === 'number' && Number.isFinite(value) ? value : null);
        if (!key || typeof key !== 'object') throw new Error('Invalid key response');
        const limitUsd = usd(key.limit),
          limitRemainingUsd = usd(key.limit_remaining);
        const creditAvailable = limitRemainingUsd === null ? true : limitRemainingUsd > 0;
        return {
          ok: true,
          creditAvailable,
          limitUsd,
          limitRemainingUsd,
          message:
            limitUsd === null
              ? 'Key accepted. It has no spending limit: set one at openrouter.ai/settings/keys before using it for build work.'
              : creditAvailable
                ? `Key accepted. $${limitRemainingUsd.toFixed(2)} of its $${limitUsd.toFixed(2)} limit remains.`
                : 'Key accepted, but its spending limit is used up. Raise it on openrouter.ai before starting work.'
        };
      }
      if (typeof data.is_available !== 'boolean') throw new Error('Invalid balance response');
      return {
        ok: true,
        creditAvailable: data.is_available,
        message: data.is_available
          ? 'Key accepted. DeepSeek reports available API credit.'
          : 'Key accepted. DeepSeek reports insufficient API credit; check your account before starting work.'
      };
    } catch {
      return {
        ok: false,
        creditAvailable: null,
        message: `Could not reach ${label} or read its response. Your key is saved; try the check again later.`
      };
    }
  }
  async function check(provider = 'deepseek') {
    const config = privateConfig(provider);
    if (!config.enabled || !config.apiKey) throw fail(`Save and enable a ${vendor(provider).label} API key first.`);
    const result = await probe(provider, config);
    const current = privateConfig(provider);
    if (checkFingerprint(provider, current) !== checkFingerprint(provider, config) || !current.enabled)
      throw fail('Connection settings changed during the check. Check the current key again.', 409);
    await persist({
      ...saved,
      [provider]: {
        ...saved[provider],
        lastCheck: { ...result, at: now(), fingerprint: checkFingerprint(provider, config) }
      }
    });
    return publicStatus(provider);
  }
  const context7Config = () => {
    const apiKey = saved.context7?.apiKey || env.CONTEXT7_API_KEY || '';
    const enabled = saved.context7?.enabled === true;
    return {
      apiKey,
      enabled,
      publicStatus: {
        configured: Boolean(apiKey),
        enabled,
        source: saved.context7?.apiKey ? 'Local settings' : env.CONTEXT7_API_KEY ? 'Environment' : 'Not configured'
      }
    };
  };
  async function saveContext7(input) {
    const apiKey = text(input.apiKey ?? '', 'Context7 API key', 1024);
    if (/\s/.test(apiKey)) throw fail('The API key must not contain spaces or line breaks.');
    const value = { ...saved.context7, enabled: input.enabled === true };
    if (apiKey) value.apiKey = apiKey;
    if (input.removeKey === true) {
      delete value.apiKey;
      value.enabled = false;
    }
    if (value.enabled && !(value.apiKey || env.CONTEXT7_API_KEY))
      throw fail('Enter a Context7 API key before enabling it.');
    await persist({ ...saved, context7: value });
    return context7Config().publicStatus;
  }
  async function anthropicModels(input) {
    const key = text(input.apiKey ?? '', 'API key', 1024) || privateConfig('anthropic').apiKey;
    return listAnthropicModels(key, fetchImpl);
  }
  return { privateConfig, publicStatus, save, check, validateModel, anthropicModels, context7Config, saveContext7 };
}
