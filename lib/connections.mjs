import { readFile, writeFile, rename, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fail, text, now } from './store.mjs';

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
  const privateConfig = () => ({
    enabled: saved.deepseek?.enabled !== false,
    apiKey: saved.deepseek?.apiKey || env.DEEPSEEK_API_KEY || '',
    model: saved.deepseek?.model || env.DEEPSEEK_MODEL || 'deepseek-flash',
    source: saved.deepseek?.apiKey ? 'Local settings' : env.DEEPSEEK_API_KEY ? 'Environment' : 'Not configured'
  });
  const publicStatus = () => {
    const config = privateConfig();
    const lastCheck = saved.deepseek?.lastCheck;
    return {
      available: config.enabled && Boolean(config.apiKey),
      configured: Boolean(config.apiKey),
      enabled: config.enabled,
      model: config.model,
      source: config.source,
      message: !config.enabled
        ? 'Disabled in Peyton'
        : config.apiKey
          ? 'API key configured · paid text-only calls'
          : 'Optional · follow the setup walkthrough',
      lastCheck:
        lastCheck?.fingerprint === fingerprint(config.apiKey)
          ? {
              ok: lastCheck.ok,
              creditAvailable: lastCheck.creditAvailable,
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
  async function save(input) {
    const current = privateConfig();
    const apiKey = text(input.apiKey ?? '', 'API key', 1024);
    if (/\s/.test(apiKey)) throw fail('The API key must not contain spaces or line breaks.');
    const model = text(input.model ?? current.model, 'Model ID', 100, true);
    const next = { ...saved, deepseek: { ...saved.deepseek, model, enabled: input.enabled !== false } };
    if (apiKey) {
      next.deepseek.apiKey = apiKey;
      delete next.deepseek.lastCheck;
    }
    if (input.removeKey === true) {
      delete next.deepseek.apiKey;
      delete next.deepseek.lastCheck;
      next.deepseek.enabled = false;
    }
    if (next.deepseek.enabled && !apiKey && !current.apiKey)
      throw fail('Enter a DeepSeek API key before enabling the connection.');
    await persist(next);
    return publicStatus();
  }
  async function check() {
    const config = privateConfig();
    if (!config.enabled || !config.apiKey) throw fail('Save and enable a DeepSeek API key first.');
    let result;
    try {
      const response = await fetchImpl('https://api.deepseek.com/user/balance', {
        headers: { Authorization: `Bearer ${config.apiKey}` },
        signal: AbortSignal.timeout(8000)
      });
      if (response.status === 401 || response.status === 403)
        result = {
          ok: false,
          creditAvailable: null,
          message: 'DeepSeek rejected this key. Check that you copied an active API key.'
        };
      else if (!response.ok)
        result = {
          ok: false,
          creditAvailable: null,
          message: `DeepSeek returned HTTP ${response.status}. Try checking again later.`
        };
      else {
        const data = await response.json();
        if (typeof data.is_available !== 'boolean') throw new Error('Invalid balance response');
        result = {
          ok: true,
          creditAvailable: data.is_available,
          message: data.is_available
            ? 'Key accepted. DeepSeek reports available API credit.'
            : 'Key accepted. DeepSeek reports insufficient API credit; check your account before starting work.'
        };
      }
    } catch {
      result = {
        ok: false,
        creditAvailable: null,
        message: 'Could not reach DeepSeek or read its response. Your key is saved; try the check again later.'
      };
    }
    if (privateConfig().apiKey !== config.apiKey || !privateConfig().enabled)
      throw fail('Connection settings changed during the check. Check the current key again.', 409);
    await persist({
      ...saved,
      deepseek: { ...saved.deepseek, lastCheck: { ...result, at: now(), fingerprint: fingerprint(config.apiKey) } }
    });
    return publicStatus();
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
  return { privateConfig, publicStatus, save, check, context7Config, saveContext7 };
}
