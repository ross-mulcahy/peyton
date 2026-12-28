import test from 'node:test';
import assert from 'node:assert/strict';
import { createSettingsUI } from '../public/settings.js';
import { createAutomationUI } from '../public/automation.js';
import { providerName, providerDisplay } from '../public/provider-display.js';
import { progressContent } from '../public/progress.js';
import { fileAccessFields, syncRunAccess, syncModelOverride } from '../public/worker-access.js';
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
    fileAccessFields,
    ticketDialog: () => {},
    modal: { close() {} },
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
  assert.match(String(automation.spendingView()), /Choose an allowed provider/);
  state.data.providerPolicies.personal.push('anthropic');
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
    assert.match(latest().body, /One text request/);
    assert.doesNotMatch(latest().body, /Approve file access/);
    assert.doesNotMatch(latest().body, /DeepSeek/);
  }
  assert.equal(calls.length, 2);
});

test('switching to Claude keeps model overrides separate and preserves edits when polling', () => {
  const input = { value: 'codex-test' };
  syncModelOverride(input, 'codex');
  syncModelOverride(input, 'anthropic');
  assert.equal(input.value, '');
  input.value = 'claude-test';
  syncModelOverride(input, 'anthropic');
  assert.equal(input.value, 'claude-test');
  syncModelOverride(input, 'codex');
  assert.equal(input.value, 'codex-test');
  syncModelOverride(input, 'anthropic');
  assert.equal(input.value, 'claude-test');
});

test('switching to Claude requires an explicit edit choice even on writable projects', () => {
  const project = { path: '/test/<folder>', folderAccess: { mode: 'read-write', path: '/test/<folder>' } };
  const markup = String(fileAccessFields(project));
  assert.match(markup, /Use project setting · Read and write/);
  assert.match(markup, /\/test\/&lt;folder&gt;/);
  const hint = {};
  const details = { querySelector: () => hint };
  const access = { value: 'inherit', dataset: {}, parentElement: { querySelector: () => details } };
  syncRunAccess(access, 'anthropic', project);
  assert.equal(access.value, 'read-only');
  assert.equal(access.disabled, false);
  assert.match(hint.textContent, /one text response/);
  for (const granted of ['read-write', 'inherit']) {
    access.value = granted;
    syncRunAccess(access, 'anthropic', project, true);
    assert.equal(access.disabled, true);
    syncRunAccess(access, 'anthropic', project);
    assert.equal(access.value, granted);
    assert.match(hint.textContent, /file text and test results to Anthropic/);
  }
  syncRunAccess(access, 'anthropic', { ...project, path: '/moved' });
  assert.match(hint.textContent, /one text response/);
  syncRunAccess(access, 'anthropic', {});
  assert.equal(access.disabled, true);
  assert.match(hint.textContent, /Set a project folder/);
  access.value = 'read-write';
  syncRunAccess(access, 'codex', project);
  assert.equal(access.value, 'inherit');
  assert.equal(details.hidden, true);
  syncRunAccess(access, 'deepseek', project);
  assert.equal(access.disabled, true);
});

test('a saved Claude assignment starts in text mode and exposes coding costs and permissions before approval', async () => {
  const quote = {
    provider: 'anthropic',
    model: 'claude-<example>',
    toolLoop: true,
    agentic: true,
    maxRequests: 12,
    inputTokenAllowance: 500000,
    maxOutputTokens: 30000,
    reservationUsd: 1.95,
    remainingUsd: 2,
    affordable: true,
    quoteKey: 'coding-grant',
    expectedUpdatedAt: 'test-revision'
  };
  const { automation, state, latest, calls } = fixture(() => quote);
  state.data.projects.push({ id: 'p', path: '/p', folderAccess: { mode: 'read-write', path: '/p' } });
  state.data.tickets.push({
    id: 't',
    title: '<change>',
    projectId: 'p',
    phases: [{ name: 'Build', assignment: { provider: 'anthropic' } }]
  });
  await automation.handleAction('queue-ticket', 't');
  assert.match(latest().body, /value="read-only" selected/);
  assert.match(latest().body, /Claude phases default to text only/);
  const values = { provider: 'anthropic', mode: 'one', model: 'claude-example' };
  await automation.handleSubmit({ id: 'execute-form' }, values, { key: 't' });
  assert.equal(calls.at(-1).body.accessMode, 'read-only');
  await automation.handleSubmit({ id: 'execute-form' }, { ...values, accessMode: 'read-write' }, { key: 't' });
  assert.deepEqual(calls.at(-1), {
    path: '/api/queue',
    body: { ...values, ticketId: 't', effort: undefined, accessMode: 'read-write' }
  });
  state.data.queue = [{ id: 'job', ticketId: 't' }];
  await automation.handleAction('queue-approve', 'job');
  assert.equal(calls.at(-1).path, '/api/queue/job/estimate');
  const { title, body } = latest();
  assert.match(title, /paid coding phase/);
  assert.match(body, /&lt;change&gt;/);
  assert.match(body, /claude-&lt;example&gt;/);
  assert.match(body, /12 API requests/);
  assert.match(body, /500,000 input tokens and 30,000 output tokens/);
  assert.match(body, /\$1\.95/);
  assert.match(body, /name="approvePaid" type="checkbox" required/);
  assert.match(body, /Approve file access, edits, tests and paid Anthropic requests/);
  assert.match(body, /node --test/);
  assert.match(body, /unittest/);
  assert.match(body, /after tests pass on the final edit/);
  assert.doesNotMatch(body, /One text request|hard stop|disabled/);
  await automation.handleSubmit({ id: 'queue-approval-form' }, { approvePaid: 'on' }, latest());
  assert.deepEqual(calls.at(-1), {
    path: '/api/queue/job/approve',
    body: { approvePaid: true, maxUsd: 1.95, quoteKey: 'coding-grant', expectedUpdatedAt: 'test-revision' }
  });
  quote.affordable = false;
  await automation.handleAction('queue-approve', 'job');
  assert.match(latest().body, /type="submit" disabled/);
  assert.match(latest().body, /Increase the API budget/);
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
    assert.equal(Boolean(info.toolLoop), Boolean(caps.toolLoop));
  }
  const markup = progressContent({
    provider: 'anthropic',
    status: 'running',
    startedAt: new Date().toISOString(),
    events: []
  });
  assert.match(markup, /Waiting for Anthropic/);
  assert.doesNotMatch(markup, /DeepSeek/);
  const coding = progressContent({
    provider: 'anthropic',
    allowEdits: true,
    status: 'running',
    startedAt: new Date().toISOString(),
    events: []
  });
  assert.doesNotMatch(coding, /Waiting for Anthropic/);
});
