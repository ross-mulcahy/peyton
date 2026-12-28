import test from 'node:test';
import assert from 'node:assert/strict';
import { createSettingsUI } from '../public/settings.js';
import { createAutomationUI } from '../public/automation.js';
import { providerName, providerDisplay } from '../public/provider-display.js';
import { progressContent } from '../public/progress.js';
import { escapeHtml } from '../public/html.js';
import { capabilities, workerProviders } from '../lib/providers.mjs';

function fixture(respond = () => ({})) {
  const calls = [],
    dialogs = [],
    nodes = new Map();
  const state = {
    workspace: 'personal',
    data: {
      connections: {
        codex: {},
        deepseek: { model: 'deepseek-test' },
        openrouter: {},
        anthropic: { configured: false, model: '', source: 'Not configured' }
      },
      providerPolicies: { work: ['codex'], personal: ['codex'] },
      tickets: [],
      projects: []
    }
  };
  const $ = id => {
    if (!nodes.has(id)) nodes.set(id, { value: '', reportValidity: () => true });
    return nodes.get(id);
  };
  const deps = {
    state,
    $,
    escape: escapeHtml,
    refresh: async () => {},
    notify: () => {},
    api: async (path, body) => {
      calls.push({ path, body });
      return respond(path, body);
    },
    openDialog: (kind, key, title, body) => dialogs.push({ kind, key, title, body: String(body) })
  };
  return {
    state,
    $,
    calls,
    latest: () => dialogs.at(-1),
    settings: createSettingsUI(deps),
    automation: createAutomationUI(deps)
  };
}

test('the setup wizard lists Claude models only on request, then saves and checks separately', async () => {
  const { settings, state, $, latest, calls } = fixture(() => ({
    models: [{ id: 'claude-example', name: 'Claude <test>' }]
  }));
  const connections = settings.connectionsView();
  assert.match(connections, /Set up Anthropic/);
  assert.doesNotMatch(connections, /Claude and Claude Code are not connected/);
  for (const workspace of ['work', 'personal'])
    assert.match(connections, new RegExp('id="policy-' + workspace + '-anthropic"[^>]*type="checkbox"\\s*>'));
  await settings.handleAction('vendor-picker');
  assert.match(latest().body, /data-id="anthropic">Anthropic · Claude API key/);
  await settings.handleAction('vendor-setup', 'anthropic');
  await settings.handleAction('setup-step', '2');
  assert.match(latest().body, /id="setup-key"[^>]*type="password"/);
  assert.match(latest().body, /id="setup-model"[^>]*value=""/);
  assert.deepEqual(calls, []);
  const key = $('#setup-key'),
    field = $('#setup-model'),
    select = $('#anthropic-models');
  key.value = 'synthetic-key';
  await settings.handleAction('anthropic-models', '', { isConnected: true });
  assert.deepEqual(calls, [{ path: '/api/connections/anthropic/models', body: { apiKey: key.value } }]);
  assert.match(select.innerHTML, /Claude &lt;test&gt;/);
  assert.equal(field.value, '');
  select.value = 'claude-example';
  select.onchange();
  assert.equal(field.value, select.value);
  const model = field.value;
  state.data.connections.anthropic = {
    model,
    configured: true,
    enabled: true,
    available: true,
    source: 'Local settings'
  };
  const form = {
    id: 'api-setup-form',
    reset: () => {
      key.value = '';
    }
  };
  await settings.handleSubmit(form, { apiKey: key.value, model }, latest());
  assert.equal(key.value, '');
  assert.deepEqual(calls[1], {
    path: '/api/connections/anthropic',
    body: { apiKey: 'synthetic-key', model, enabled: true }
  });
  assert.equal(calls.length, 2);
  assert.doesNotMatch(latest().body, /synthetic-key|reported credit availability/);
  assert.match(latest().body, /Check key and model/);
  await settings.handleAction('check-api', 'anthropic', {});
  assert.equal(calls[2].path, '/api/connections/anthropic/check');
  assert.deepEqual(state.data.providerPolicies, { work: ['codex'], personal: ['codex'] });
  await settings.handleSubmit({ id: 'provider-policy-form' }, { 'personal-anthropic': 'on', 'work-codex': 'on' }, {});
  assert.deepEqual(calls[3], { path: '/api/provider-policies', body: { work: ['codex'], personal: ['anthropic'] } });
  assert.match(settings.connectionsView(), /data-action="remove-api-key" data-id="anthropic"/);
  await settings.handleAction('remove-api-key', 'anthropic', {});
  assert.deepEqual(calls[4], { path: '/api/connections/anthropic', body: { removeKey: true, enabled: false } });
});

test('changing keys during discovery discards the old list and preserves a manual choice', async () => {
  let finish;
  const { state, settings, $, calls } = fixture(
    () =>
      new Promise(resolve => {
        finish = resolve;
      })
  );
  state.data.connections.anthropic.configured = true;
  await settings.handleAction('vendor-setup', 'anthropic');
  await settings.handleAction('setup-step', '2');
  $('#setup-model').value = 'claude-manual';
  const button = { isConnected: true };
  const loading = settings.handleAction('anthropic-models', '', button);
  assert.deepEqual(calls[0].body, { apiKey: '' });
  $('#setup-key').value = 'replacement';
  $('#setup-key').oninput();
  finish({ models: [{ id: 'claude-stale', name: 'Stale' }] });
  await loading;
  assert.equal($('#model-choices').hidden, true);
  assert.equal($('#anthropic-models').innerHTML, '');
  assert.equal($('#setup-model').value, 'claude-manual');
  assert.equal(button.disabled, false);
});

test('Anthropic prices, reviewer, paid scoping and decision review use the right provider', async () => {
  const { automation, state, latest, calls } = fixture(() => ({
    provider: 'anthropic',
    model: 'claude-example',
    maxOutputTokens: 100,
    affordable: true
  }));
  state.data.connections.anthropic = { model: 'claude-example', available: true };
  state.data.reviewSettings = { provider: 'anthropic', enabled: true, deepseekMaxUsdPerTicket: 0.5 };
  const spending = String(automation.spendingView());
  assert.match(spending, /Enter Anthropic prices manually/);
  assert.match(spending, /id="price-model-0"[^>]*value="claude-example"/);
  assert.match(spending, /option value="anthropic" selected/);
  for (const type of ['scope', 'decision']) {
    const values = { provider: 'anthropic', paidLimitUsd: '1' };
    assert.equal(await automation.handleSubmit({ id: type + '-form' }, values, { key: 'test' }), true);
    assert.equal(calls.at(-1).path, '/api/runs/quote');
    assert.equal(calls.at(-1).body.type, type);
    assert.match(latest().title, /paid Anthropic/);
    assert.match(latest().body, /Approve this paid Anthropic call/);
    assert.doesNotMatch(latest().body, /DeepSeek/);
  }
  assert.equal(calls.length, 2);
});

test('browser labels and controls agree with the worker registry', () => {
  for (const id of workerProviders) {
    const info = providerDisplay(id),
      caps = capabilities(id);
    assert.equal(providerName(id), caps.label);
    assert.equal(Boolean(info.metered), caps.billing === 'metered');
    assert.equal(Boolean(info.reasoningEffort), caps.reasoningEffort);
    assert.equal(Boolean(info.localFiles), caps.localFiles);
    assert.equal(Boolean(info.textOnly), !caps.localFiles);
  }
  const markup = progressContent({
    provider: 'anthropic',
    status: 'running',
    startedAt: new Date().toISOString(),
    events: []
  });
  assert.match(markup, /Waiting for Anthropic/);
  assert.doesNotMatch(markup, /DeepSeek/);
});
