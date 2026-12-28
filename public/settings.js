import { html } from './html.js';
import { providerName } from './provider-display.js';

export function createSettingsUI({ state, $, escape, api, openDialog, refresh, notify }) {
  let wizard = { provider: 'deepseek', step: 1 };
  const date = value => new Date(value).toLocaleString();
  const link = (url, title) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${title}</a>`;
  const steps = (names, current) =>
    `<ol class="setup-steps">${names.map((name, i) => `<li ${i + 1 === current ? 'aria-current="step"' : ''}><span aria-hidden="true">${i + 1}</span>${name}</li>`).join('')}</ol>`;
  const vendorNotes = {
    openai: {
      title: 'Direct OpenAI API',
      text: 'Codex already works through your ChatGPT sign-in. Direct OpenAI API calls use a separate API connection and billing account. This adapter is not implemented in Peyton yet; no key is collected here.',
      links: [
        ['https://platform.openai.com/api-keys', 'API keys'],
        [
          'https://help.openai.com/en/articles/9039756-managing-billing-for-chatgpt-and-the-api-platform',
          'Understand separate API billing'
        ]
      ]
    }
  };

  const apiVendors = {
    deepseek: {
      monogram: 'd',
      keyStep: `<h2>Get your DeepSeek API key</h2><ol class="instructions"><li>Sign in to ${link('https://platform.deepseek.com/', 'DeepSeek Platform')} with your existing account.</li><li>Open API keys and create a key for Peyton, or use a key you already have.</li><li>Check your account has API credit. You can use your existing balance.</li><li>Keep the key ready to enter on the next step. Do not paste it into a ticket or this chat.</li></ol><p class="hint">DeepSeek uses API billing. This connection supports text work; it does not read local project files or run commands.</p><p>${link('https://api-docs.deepseek.com/', 'DeepSeek’s official setup guide')}</p>`,
      modelHelp: 'Use a model ID supported by your DeepSeek account. You can override it for each run.',
      checkCopy:
        'This check contacts DeepSeek’s account-balance endpoint. It sends your API credential to DeepSeek for authentication; it sends no ticket content and requests no model generation.',
      useCopy:
        'After setup, choose DeepSeek when scoping an idea or running a text-only ticket phase. Each task run uses paid API usage.',
      card: 'Text-only scoping and drafting through your API account. Paid task calls start only when you start a run.'
    },
    openrouter: {
      monogram: 'o',
      keyStep: `<h2>Get an OpenRouter API key with a spending limit</h2><ol class="instructions"><li>Sign in to ${link('https://openrouter.ai/settings/keys', 'OpenRouter keys')} and add credit if needed.</li><li>Create a key for Peyton and give it a credit limit. Build work makes many model calls per phase, so the key’s limit is the hard stop on spending.</li><li>In ${link('https://openrouter.ai/settings/privacy', 'privacy settings')}, keep prompt logging off. Peyton also asks OpenRouter to skip providers that train on prompts for reviews.</li><li>Pick a model from ${link('https://openrouter.ai/models', 'the model list')} and copy its ID, for example a provider/model slug.</li></ol><p class="hint">OpenRouter build work runs in the same Codex sandbox as Codex itself, with your OpenRouter key instead of your ChatGPT sign-in. The Codex CLI must be installed. Independent reviews are one direct API call.</p>`,
      modelHelp:
        'An OpenRouter model ID, such as provider/model. You can override it for each run. Confirm its prices in Spending controls before paid work.',
      checkCopy:
        'This check reads the key’s own record (its limit and remaining credit) from OpenRouter. It sends no ticket content and requests no model generation.',
      useCopy:
        'After setup, allow OpenRouter for a Space below, confirm the model’s prices in Spending controls, set a ticket budget, then choose OpenRouter as a phase worker or as the independent reviewer. Build results with a new model are unproven until you run the outcome benchmark with it.',
      card: 'Any OpenRouter model as a paid worker in the Codex sandbox, or as the independent reviewer. Needs a key with a spending limit.'
    },
    anthropic: {
      monogram: 'A',
      pickerLabel: 'Claude API key',
      modelPicker: html`<button type="button" class="button" data-action="anthropic-models" aria-describedby="model-disclosure">Load models</button>
        <p id="model-disclosure" class="hint">Sends the key to Anthropic to list available models. No key is saved and no message is generated.</p>
        <p class="hint" id="model-status" role="status"></p>
        <div class="field" id="model-choices" hidden><label for="anthropic-models">Available Claude models</label><select id="anthropic-models"></select></div>`,
      keyStep: html`<h2>Connect Claude through Anthropic</h2>
        <ol class="instructions">
          <li>Create a key for Peyton in the <a href="https://platform.claude.com/settings/keys" target="_blank" rel="noopener noreferrer">Claude Console</a>. API usage is billed separately from your Claude subscription.</li>
          <li>On the next screen, enter the key and load available models or enter an exact Claude API model ID.</li>
          <li>Save the connection and check model access. Keep keys out of tickets and chat.</li>
        </ol>
        <p class="hint">For coding phases, give Claude read and write access and approve the estimate. Peyton can send file text and test results to Anthropic. Scoping and reviews use text only.</p>`,
      modelHelp: 'Use the same Claude API model ID when confirming prices in Spending controls.',
      checkCopy:
        'Peyton sends the key and model ID to Anthropic to check access. This sends no project content and requests no generated response.',
      checkLabel: 'Check key and model',
      checkLimit: 'A successful check confirms model access. It does not check your balance or test a paid message.',
      useCopy:
        'Allow Anthropic for Work or Personal in Connections, then enter the model’s rates in Spending controls. For coding, set a ticket budget, choose Anthropic and grant read and write access. Claude can also handle scoping, code review, guidance and Ask Peyton.',
      card: 'Paid Claude API for coding, scoping, independent review and Ask Peyton. Coding requires a project folder and passing Node or Python tests.'
    }
  };
  const apiProviders = Object.keys(apiVendors);

  function permissionHint(provider) {
    const status = state.data.connections[provider];
    if (!status?.available) return 'Connection setup needed';
    if (!apiVendors[provider]) return 'Connected';
    return status.lastCheck ? (status.lastCheck.ok ? 'Key checked' : 'Last check failed') : 'Enabled · unchecked';
  }

  function providerPermissions() {
    const policies = state.data.providerPolicies ?? { work: ['codex', 'deepseek'], personal: ['codex', 'deepseek'] };
    const all = ['codex', ...apiProviders];
    return `<section class="panel"><h2 id="provider-permissions-heading">Providers allowed by workspace</h2><p class="muted">Choose which providers may receive tasks from Work and Personal. A provider must also be connected before it can run.</p><form id="provider-policy-form" action="/api/provider-policies" method="post" aria-labelledby="provider-permissions-heading"><div class="policy-grid">${['work', 'personal'].map(workspace => `<fieldset class="policy-group"><legend>${workspace === 'work' ? 'Work' : 'Personal'}</legend>${all.map(provider => `<div class="checkbox"><input id="policy-${workspace}-${provider}" name="${workspace}-${provider}" type="checkbox" ${policies[workspace].includes(provider) ? 'checked' : ''}><label for="policy-${workspace}-${provider}">Allow ${providerName(provider)}<span class="hint">${permissionHint(provider)}</span></label></div>`).join('')}</fieldset>`).join('')}</div><p class="hint">Uncheck every provider to keep a workspace manual-only. Saved assignments and history remain visible. Finish or cancel an active run before changing these permissions.</p><div class="form-footer"><span id="policy-save-status" role="status" class="hint"></span><button class="button primary" type="submit" ${state.data.active ? 'disabled' : ''}>Save provider permissions</button></div></form></section>`;
  }

  function context7Card() {
    const c = state.data.connections.context7;
    if (!c) return '';
    return `<section class="panel"><h2 id="context7-heading">Context7 documentation</h2><p>Retrieve focused library documentation once, then reuse short cached excerpts in ticket runs. No extra AI call is needed. Off by default for both Spaces.</p><p><strong>${c.configured ? (c.enabled ? 'Key saved · connection enabled' : 'Key saved · connection disabled') : 'API key needed'}</strong></p><details><summary>Set up Context7 & limits</summary><p>1. Create a key in the <a href="https://context7.com/dashboard" target="_blank" rel="noopener noreferrer">Context7 dashboard</a>. 2. Paste it below and save. 3. Allow the appropriate Spaces. 4. Add library questions in Project context and choose Fetch project docs.</p><form id="context7-key-form" action="/api/connections/context7" method="post" aria-labelledby="context7-heading"><div class="field"><label for="context7-key">Context7 API key${c.configured ? ' (blank keeps saved key)' : ''}</label><input id="context7-key" name="apiKey" type="password" autocomplete="new-password" autocapitalize="none" spellcheck="false" maxlength="1024" aria-describedby="context7-storage"><p id="context7-storage" class="hint">Saved privately on this Mac, excluded from backups and never returned to the browser. Do not paste keys into tickets or chat. Saving makes no external request.</p></div><div class="checkbox"><input id="context7-enabled" name="enabled" type="checkbox" ${c.enabled ? 'checked' : ''}><label for="context7-enabled">Enable Context7 connection</label></div><div class="checkbox"><input id="context7-remove" name="removeKey" type="checkbox"><label for="context7-remove">Remove the locally saved key and disable connection</label></div><button class="button" type="submit">Save Context7 key</button></form><hr><form id="context7-policy-form" action="/api/context7/policies" method="post" aria-label="Context7 Space permissions and limits"><div class="policy-grid">${[
      'work',
      'personal'
    ]
      .map(space => {
        const p = c.spaces[space];
        return `<fieldset><legend>${space === 'work' ? 'Work' : 'Personal'}</legend><div class="checkbox"><input id="ctx-${space}" name="${space}-enabled" type="checkbox" ${p.enabled ? 'checked' : ''}><label for="ctx-${space}">Allow documentation queries and cached excerpts</label></div><div class="field"><label for="ctx-${space}-daily">Daily request limit</label><input id="ctx-${space}-daily" name="${space}-daily" type="number" min="0" max="100" step="1" required value="${p.daily}"></div><div class="field"><label for="ctx-${space}-monthly">Monthly request limit</label><input id="ctx-${space}-monthly" name="${space}-monthly" type="number" min="0" max="1000" step="1" required value="${p.monthly}"></div><p class="hint">${p.today} today · ${p.thisMonth} this month · ${p.cached} cached. UTC calendar limits. Zero stops new requests.</p></fieldset>`;
      })
      .join(
        ''
      )}</div><div class="field"><label for="context7-ttl">Cache lifetime in days</label><input id="context7-ttl" name="ttlDays" type="number" min="1" max="30" step="1" required value="${c.ttlDays}"></div><p class="hint">Cache is separate for Work and Personal, lasts ${c.ttlDays} days, and is limited to 64 excerpts. Up to two requests per fetch; failures count and are never retried automatically. These are request caps, not dollar budgets: check your Context7 plan and billing limits. Only saved library questions are sent, never whole tickets or project files.</p><button class="button primary" type="submit">Save Context7 permissions & limits</button> <button class="button" type="button" data-action="context7-clear">Clear documentation cache</button></form></details></section>`;
  }

  function apiCard(provider) {
    const v = apiVendors[provider],
      c = state.data.connections[provider];
    if (!c) return '';
    return html`<section class="connection-card">
      <span class="connection-monogram" aria-hidden="true">${v.monogram}</span>
      <h2>${providerName(provider)}</h2>
      <span class="badge ${c.available ? '' : 'neutral'}">${c.available ? 'Enabled' : c.configured ? 'Disabled' : 'Not configured'}</span>
      <p>${c.message}</p><p>${v.card}</p>
      <p class="hint prewrap">Model · ${c.model || 'not chosen'}<br>Key source · ${c.source}</p>
      ${c.lastCheck ? html`<p class="${c.lastCheck.ok ? 'hint' : 'error'}">Last check · ${c.lastCheck.message} (${date(c.lastCheck.at)})</p>` : html`<p class="hint">Key not checked yet.</p>`}
      <div class="actions">
        <button class="button primary" data-action="vendor-setup" data-id="${provider}">${c.configured ? `Review ${providerName(provider)} setup` : `Set up ${providerName(provider)}`}</button>
        ${c.enabled && c.configured && html`<button class="text-button" data-action="disable-api" data-id="${provider}">Disable connection</button>`}
      </div>
      ${
        c.source === 'Local settings' &&
        html`<details><summary>Remove saved key</summary>
        <p>This disables the connection and removes its key from Peyton. The key stays valid at ${providerName(provider)} until you revoke it there.</p>
        <button class="button danger" type="button" data-action="remove-api-key" data-id="${provider}">Remove key and disable</button>
      </details>`
      }
    </section>`;
  }

  function connectionsView() {
    if (state.data.workProfile)
      return html`<div class="page-heading"><h1 id="page-title" tabindex="-1">Work connections</h1></div>
     <section class="panel"><h2>Isolated Work</h2><p>Only Anthropic is available here. Your projects and keys stay separate from the regular Peyton workspace.</p>
     <p class="hint">Project root · ${state.data.workProfile.projectRoot}</p></section>
     ${apiCard('anthropic')}`;
    const { codex } = state.data.connections;
    return `<div class="page-heading"><div><h1 id="page-title" tabindex="-1">Connections</h1><p>Connections are shared across this Peyton installation. Choose permissions separately for Work and Personal.</p></div><button class="button primary" data-action="vendor-picker">Add or set up a vendor</button></div>${providerPermissions()}${context7Card()}<div class="connection-grid"><section class="connection-card"><span class="connection-monogram" aria-hidden="true">⌘</span><h2>Codex</h2><span class="badge ${codex.available ? '' : 'neutral'}">${codex.available ? 'ChatGPT connected' : 'Setup needed'}</span><p>${escape(codex.message)}</p><p>Local coding and research using your ChatGPT sign-in. Subscription limits apply.</p><button class="button" data-action="vendor-setup" data-id="codex">Walk through Codex setup</button></section>${apiProviders.map(apiCard).join('')}</div><section class="panel"><h2>Peyton diagnostic logs</h2><p>Local workflow, queue, provider and request metadata for debugging. Ticket text, answers, prompts, credentials and raw errors are excluded. Both Spaces share this local diagnostic export.</p><p class="hint">Rotated automatically: up to 5 MiB across five files; retained for at most 7 days. Logs are separate from workspace backups.</p><button class="button" data-action="diagnostic-status">View logging status</button> <a class="button" href="/api/diagnostics/download" download>Download diagnostic logs</a></section><section class="panel"><h2>Other vendors</h2><p class="muted">Direct OpenAI API access is not available yet.</p><div class="actions"><button class="button" data-action="vendor-notes" data-id="openai">Direct OpenAI API</button></div></section><section class="panel"><h2>Keep a copy of your workspace</h2><p class="muted">Back up both boards, project context, tickets, decisions, and saved run outputs. Connection keys are excluded.</p><button class="button" data-action="view" data-id="backups">Open backups & restore</button></section>`;
  }

  function picker() {
    openDialog(
      'vendor-picker',
      '',
      'Choose a tool to set up',
      html`<p class="hint">Choose a subscription or a paid API connection.</p>
        <div class="setup-choices">
          <button class="button" data-action="vendor-setup" data-id="codex">Codex · ChatGPT sign-in</button>
          ${apiProviders.map(id => html`<button class="button" data-action="vendor-setup" data-id="${id}">${providerName(id)} · ${apiVendors[id].pickerLabel ?? 'API key'}</button>`)}
          <button class="button" data-action="vendor-notes" data-id="openai">OpenAI API · setup notes</button>
        </div>`,
      'VENDOR WALKTHROUGH'
    );
  }

  function walkthrough(provider = wizard.provider, step = 1) {
    if (provider !== 'codex' && (!apiVendors[provider] || !state.data.connections[provider]))
      throw new Error('Refresh Connections before setting up this provider.');
    wizard = { provider, step };
    const conn = state.data.connections[provider];
    const v = apiVendors[provider];
    const codex = state.data.connections.codex;
    let body;
    if (provider === 'codex') {
      body =
        steps(['Sign in', 'Use in a ticket'], step) +
        (step === 1
          ? `<h2>Use your existing ChatGPT account</h2><p>Install the official Codex CLI if needed, then run <code>codex login</code> in your terminal and choose ChatGPT sign-in.</p><p>${link('https://developers.openai.com/codex/cli', 'Official Codex CLI setup')}</p><div class="notice">${escape(codex.message)}</div><button class="button" data-action="check-codex">Refresh sign-in status</button><div class="form-footer"><button class="button" data-action="vendor-picker">Choose another vendor</button><button class="button primary" data-action="setup-step" data-id="2" ${codex.available ? '' : 'disabled'}>Continue</button></div>`
          : '<h2>Start with a small, read-only task</h2><ol class="instructions"><li>Create or open a project and add its brief.</li><li>Create a ticket with requirements and acceptance criteria.</li><li>Choose Codex as its worker and start its next phase.</li><li>Review the output before enabling file edits for a future run.</li></ol><p class="hint">Peyton uses your existing Codex connection. Your plan’s usage limits still apply.</p><div class="form-footer"><button class="button" data-action="setup-step" data-id="1">Back</button><button class="button primary" data-action="finish-setup">Finish setup</button></div>');
    } else if (step === 1) {
      body =
        steps(['Get a key', 'Save locally', 'Check connection'], step) +
        `${v.keyStep}<div class="form-footer"><button class="button" data-action="vendor-picker">Choose another vendor</button><button class="button primary" data-action="setup-step" data-id="2">I have my API key</button></div>`;
    } else if (step === 2) {
      body =
        steps(['Get a key', 'Save locally', 'Check connection'], step) +
        `<form id="api-setup-form" action="/api/connections/${provider}" method="post"><h2>Save the connection locally</h2><div class="field"><label for="setup-key">${providerName(provider)} API key ${conn.configured ? '(leave blank to keep the current key)' : '*'}</label><input id="setup-key" name="apiKey" type="password" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="1024" ${conn.configured ? '' : 'required'} autofocus aria-describedby="key-storage"><p class="hint" id="key-storage">Stored in a private local file under the account running Peyton. The saved key is never returned to the browser or included in workspace backups.</p></div>${v.modelPicker ?? ''}<div class="field"><label for="setup-model">Default ${providerName(provider)} model ID *</label><input id="setup-model" name="model" value="${escape(conn.model)}" required maxlength="100" spellcheck="false" autocapitalize="none"><p class="hint">${v.modelHelp}</p></div><p class="notice">Saving enables the connection immediately. It does not send a model request or start a task.</p><div class="form-footer"><button class="button" type="button" data-action="setup-step" data-id="1">Back</button><button class="button primary" type="submit">Save connection & continue</button></div></form>`;
    } else {
      body =
        steps(['Get a key', 'Save locally', 'Check connection'], step) +
        `<h2>${v.checkLabel ?? 'Check the key before starting work'}</h2><p>${v.checkCopy}</p>${conn.lastCheck ? `<div class="${conn.lastCheck.ok ? 'notice' : 'error'}" role="status">${escape(conn.lastCheck.message)}</div>` : '<p class="notice">Connection saved. It has not been checked yet.</p>'}<button class="button primary" data-action="check-api" data-id="${provider}">${v.checkLabel ?? 'Check key'}${conn.lastCheck ? ' again' : ''}</button><p class="hint">${v.checkLimit ?? 'The check verifies the key and reported credit availability. It does not verify model access.'}</p><p>${v.useCopy}</p><div class="form-footer"><button class="button" data-action="setup-step" data-id="2">Edit connection</button><button class="button" data-action="finish-setup">${conn.lastCheck?.ok ? 'Finish setup' : 'Finish without a successful check'}</button></div>`;
    }
    openDialog(
      'vendor-setup',
      provider,
      provider === 'codex' ? 'Set up Codex' : `Set up ${providerName(provider)}`,
      body,
      `STEP ${step} OF ${provider === 'codex' ? 2 : 3}`
    );
    if (step === 2 && v?.modelPicker) {
      const field = $('#setup-model'),
        key = $('#setup-key'),
        select = $('#anthropic-models');
      select.onchange = () => {
        if (select.value) field.value = select.value;
      };
      field.oninput = () => {
        select.value = '';
      };
      key.oninput = () => {
        $('#model-status').textContent = '';
        $('#model-choices').hidden = true;
        select.innerHTML = '';
      };
    }
  }

  async function loadModels(button) {
    const key = $('#setup-key'),
      status = $('#model-status'),
      select = $('#anthropic-models');
    if (!key.reportValidity()) return;
    if ($('#dialog-error')) $('#dialog-error').hidden = true;
    button.disabled = true;
    const apiKey = key.value;
    status.textContent = 'Loading available models…';
    $('#model-choices').hidden = true;
    try {
      const { models } = await api('/api/connections/anthropic/models', { apiKey });
      if (!button.isConnected || key.value !== apiKey) return;
      select.innerHTML = String(
        html`<option value="">Choose a model</option>${models.map(m => html`<option value="${m.id}">${m.name && m.name !== m.id ? `${m.name} · ${m.id}` : m.id}</option>`)}`
      );
      $('#model-choices').hidden = !models.length;
      status.textContent = models.length
        ? 'Select a model below or enter its ID manually.'
        : 'No models returned. Enter a model ID manually.';
    } catch (error) {
      if (!button.isConnected || key.value !== apiKey) return;
      status.textContent = 'Enter a model ID manually or try loading again.';
      throw error;
    } finally {
      button.disabled = false;
    }
  }

  function backupsView() {
    const backups = state.data.backups ?? [];
    return `<div class="page-heading"><div><h1 id="page-title" tabindex="-1">Backups</h1><p>Both boards, their context, and the work behind every ticket.</p></div><div class="actions"><button class="button" data-action="restore-backup">Restore a backup</button><button class="button primary" data-action="create-backup" ${state.data.active ? 'disabled' : ''}>Create backup</button></div></div><section class="panel"><h2>What your backup includes</h2><p>Work and Personal projects, Inbox captures, tickets, phases, questions and answers, decisions, review history, saved file snapshots and diffs, full run event history, run JSON outputs and schemas, ticket budgets, recorded usage/cost estimates, queue history, and Updates.</p><p class="hint">Trash and deleted records are included so they remain recoverable. Unfinished queue entries restore paused. Restoring clears execution approvals, worker dispatch and current verification stamps. Working copies remain outside the backup. Connection keys, local price confirmations, desktop-alert preferences, workspace provider permissions, Codex sign-in credentials, previews, scratch folders, and external project/repository files are excluded. Backups are plain JSON and are not encrypted.</p><div class="notice">Local backups are saved in Peyton’s data/backups folder on this Mac. Download a copy and keep it on an external drive or your preferred backup service to protect against losing this Mac.</div>${state.data.active ? '<p class="hint">Finish or cancel the active run before creating a consistent backup or restoring data.</p>' : ''}</section>${backups.length ? `<div class="row-list">${backups.map(backup => `<div class="list-row"><div><h2>${backup.kind === 'before-restore' ? 'Recovery copy before restore' : 'Workspace backup'}</h2><p>${escape(date(backup.createdAt))} · ${backup.counts.projects} projects · ${backup.counts.tickets} tickets · ${backup.counts.captures ?? 0} captures · ${backup.counts.runs} runs · ${backup.counts.trash ?? 0} Trash groups</p><p class="hint">${(backup.bytes / 1024).toFixed(1)} KiB · ${backup.files} saved output files${backup.icloud ? ` · ${backup.icloud.state === 'saved_to_drive' ? 'Copy saved to iCloud Drive' : 'iCloud copy failed'}` : ''}</p></div><a class="button" href="/api/backups/${escape(backup.id)}/download" download>Download backup</a></div>`).join('')}</div>` : '<div class="empty-state"><h2>No backups yet.</h2><p>Create a backup, then download a copy to keep outside this app’s data folder.</p></div>'}`;
  }

  function restorePicker() {
    openDialog(
      'restore-backup',
      '',
      'Review a backup before restoring',
      `<form id="backup-preview-form" action="/api/backups/preview" method="post"><div class="field"><label for="backup-file">Peyton backup file *</label><input id="backup-file" type="file" name="file" accept=".json,application/json" required aria-describedby="backup-help"><p class="hint" id="backup-help">Choose a version 1 or 2 .peyton-backup.json file up to 256 MiB. Its checksum and record relationships will be checked before you can restore it.</p></div><p class="hint">Selecting and reviewing a file does not change your workspace.</p><button class="button primary" type="submit">Review backup</button></form>`,
      'RESTORE · STEP 1 OF 2'
    );
  }

  function restoreReview(preview) {
    openDialog(
      'restore-confirm',
      preview.token,
      'Replace your workspace with this backup?',
      `<div class="panel"><h2>Backup from ${escape(date(preview.createdAt))}</h2><p>${preview.counts.projects} projects · ${preview.counts.tickets} tickets · ${preview.counts.captures ?? 0} captures · ${preview.counts.runs} runs · ${preview.counts.trash ?? 0} Trash groups · ${preview.files} saved output files</p><p class="hint">Current workspace: ${preview.current.projects} projects · ${preview.current.tickets} tickets · ${preview.current.captures ?? 0} captures · ${preview.current.runs} runs.</p></div><p>This replaces the records for both Work and Personal, including Trash. Counts include deleted records. Peyton will first save a recovery backup of your current workspace, which you can download or restore afterward.</p><p class="hint">Existing connection credentials and workspace provider permissions remain unchanged on this Mac. External project files are not changed. Restored runs never start automatically.</p><form id="backup-restore-form" action="/api/backups/restore" method="post"><div class="checkbox"><input id="confirm-restore" name="confirm" type="checkbox" required><label for="confirm-restore">Replace both Work and Personal with the reviewed backup.</label></div><div class="form-footer"><button class="button" type="button" data-action="restore-backup">Choose a different file</button><button class="button primary" type="submit">Restore workspace</button></div></form>`,
      'RESTORE · STEP 2 OF 2'
    );
  }

  async function handleAction(action, key, button) {
    if (action === 'context7-clear') {
      await api('/api/context7/clear', {});
      await refresh();
      notify('Context7 cache cleared. Request counters were preserved.');
    } else if (action === 'diagnostic-status') {
      const status = await api('/api/diagnostics', undefined, 'GET');
      openDialog(
        'diagnostics',
        '',
        'Peyton diagnostic logs',
        `<p role="status">${status.healthy ? 'Logging is working.' : `Logging could not write (${escape(status.lastError)}). App work continues.`}</p><p>${status.written} records written this session · ${status.pending} waiting · ${status.dropped} dropped.</p><p>Up to 5 MiB, retained for at most 7 days. No ticket text, answers, credentials or raw provider output.</p><p>Logging is ${status.enabled ? 'on' : 'off'}. Turning it off stops new records; existing files still expire after 7 days.</p><a class="button" href="/api/diagnostics/download" download>Download diagnostic logs</a> <button type="button" class="button" data-action="diagnostic-toggle" data-id="${status.enabled ? 'off' : 'on'}">Turn logging ${status.enabled ? 'off' : 'on'}</button>`
      );
    } else if (action === 'diagnostic-toggle') {
      await api('/api/diagnostics/settings', { enabled: key === 'on' });
      $('#modal').close();
      notify(
        key === 'on' ? 'Diagnostic logging is on.' : 'Diagnostic logging is off. Existing files expire after 7 days.'
      );
    } else if (action === 'vendor-picker') picker();
    else if (action === 'vendor-setup') walkthrough(key);
    else if (action === 'anthropic-models' && apiVendors[wizard.provider]?.modelPicker && wizard.step === 2)
      await loadModels(button);
    else if (action === 'setup-step') walkthrough(wizard.provider, Number(key));
    else if (action === 'finish-setup') {
      $('#modal').close();
      state.view = 'connections';
      await refresh();
      notify('Connection setup saved. No task has started.');
    } else if (action === 'vendor-notes') {
      const vendor = vendorNotes[key];
      openDialog(
        'vendor-notes',
        key,
        vendor.title,
        `<span class="badge neutral">Adapter not available yet</span><p class="notice">${vendor.text}</p><div class="actions">${vendor.links.map(([url, name]) => link(url, name)).join('')}</div><div class="form-footer"><button class="button" data-action="vendor-picker">Back to vendors</button></div>`,
        'PLAN BEFORE ADDING A SERVICE'
      );
    } else if (action === 'check-codex' || action === 'check-api') {
      button.disabled = true;
      await api(`/api/connections/${action === 'check-codex' ? 'codex' : key}/check`, {});
      await refresh();
      walkthrough(wizard.provider, wizard.step);
    } else if (action === 'disable-api' && apiVendors[key]) {
      button.disabled = true;
      await api(`/api/connections/${key}`, { enabled: false });
      await refresh();
      notify(`${providerName(key)} disabled. Saved credentials remain local.`);
    } else if (action === 'remove-api-key' && apiVendors[key]) {
      button.disabled = true;
      await api(`/api/connections/${key}`, { enabled: false, removeKey: true });
      await refresh();
      notify(`${providerName(key)} disabled. The locally saved key was removed.`);
    } else if (action === 'create-backup') {
      button.disabled = true;
      const backup = await api('/api/backups', {});
      await refresh();
      notify(
        backup.icloud?.state === 'saved_to_drive'
          ? 'Backup saved locally and to iCloud Drive. Check Finder for upload status.'
          : backup.icloud?.state === 'failed'
            ? 'Local backup saved. The iCloud copy failed; open iCloud to retry.'
            : 'Backup created. Download a copy to keep outside this Mac.'
      );
    } else if (action === 'restore-backup') restorePicker();
    else return false;
    return true;
  }

  async function handleSubmit(form, values, dialog) {
    if (form.id === 'context7-key-form') {
      await api('/api/connections/context7', {
        apiKey: values.apiKey,
        enabled: values.enabled === 'on',
        removeKey: values.removeKey === 'on'
      });
      form.reset();
      await refresh();
      notify('Context7 key settings saved. No external request was made.');
    } else if (form.id === 'context7-policy-form') {
      await api('/api/context7/policies', {
        ttlDays: Number(values.ttlDays),
        ...Object.fromEntries(
          ['work', 'personal'].map(s => [
            s,
            {
              enabled: values[`${s}-enabled`] === 'on',
              daily: Number(values[`${s}-daily`]),
              monthly: Number(values[`${s}-monthly`])
            }
          ])
        )
      });
      await refresh();
      notify('Context7 permissions and limits saved for Work and Personal.');
    } else if (form.id === 'provider-policy-form') {
      const policies = Object.fromEntries(
        ['work', 'personal'].map(workspace => [
          workspace,
          ['codex', ...apiProviders].filter(provider => values[`${workspace}-${provider}`] === 'on')
        ])
      );
      await api('/api/provider-policies', policies);
      await refresh();
      $('#policy-save-status').textContent = 'Provider permissions saved for Work and Personal.';
      notify('Provider permissions saved.');
    } else if (form.id === 'api-setup-form') {
      const provider = wizard.provider;
      if (!apiVendors[provider] || dialog.key !== provider || wizard.step !== 2)
        throw new Error('Reopen connection setup before saving a key.');
      await api(`/api/connections/${provider}`, { ...values, enabled: true });
      // Remove the entered secret from the DOM before rendering the next step.
      form.reset();
      await refresh();
      walkthrough(provider, 3);
    } else if (form.id === 'backup-preview-form') {
      const file = form.querySelector('input[type="file"]').files[0];
      if (!file || file.size > 256 * 1024 * 1024) throw new Error('Choose a backup file up to 256 MiB.');
      let backup;
      try {
        backup = JSON.parse(await file.text());
      } catch {
        throw new Error('This file is not valid JSON. Choose a full Peyton backup.');
      }
      const preview = await api('/api/backups/preview', { backup });
      restoreReview(preview);
    } else if (form.id === 'backup-restore-form') {
      await api('/api/backups/restore', { token: dialog.key, confirm: values.confirm === 'on' });
      $('#modal').close();
      state.view = 'backups';
      state.projectId = '';
      await refresh();
      notify('Workspace restored. A recovery copy of the previous workspace is available below.');
    } else return false;
    return true;
  }
  return { connectionsView, backupsView, handleAction, handleSubmit };
}
