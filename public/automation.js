import { submitObjective } from './objectives.js';
import { displayComparison } from './approve-examples.js';
import { projectSpending, reviewerFor, reviewerForm, submitProjectSpending } from './space-spending.js';
import { providerName, providerDisplay } from './provider-display.js';
import { todoList } from './next-step.js';
import { html, raw } from './html.js';
import { pageHeading } from './workspace-views.js';
import { queueView as renderQueue, updatesView as renderUpdates } from './activity-views.js';
import { benchmarkMarkup } from './benchmarks.js';
import { usageMarkup } from './usage.js';
import { learningMarkup } from './learning.js';
import { projectAutonomy } from './autonomy.js';
import { ownerFileMarkup } from './owner-file.js';
const usd = value =>
  `$${Number(value ?? 0)
    .toFixed(6)
    .replace(/0+$/, '')
    .replace(/\.$/, '.00')}`;
export function modelPriceStatus(data, model = data.connections?.deepseek?.model) {
  const rate = (data.billingRates ?? []).find(rate => rate.model === model),
    confirmed = Date.parse(rate?.confirmedAt);
  return {
    model,
    status: !rate
      ? 'missing'
      : rate.pendingIncrease ||
          !Number.isFinite(confirmed) ||
          confirmed > Date.now() + 60000 ||
          Date.now() - confirmed > 30 * 86400000
        ? 'expired'
        : 'confirmed'
  };
}
export const freshUpdates = (updates, seen) => updates.filter(update => !seen.has(update.id) && !update.readAt);
export function deliverDesktopUpdates(updates, { enabled, NotificationImpl, onOpen }) {
  if (!enabled || !NotificationImpl || NotificationImpl.permission !== 'granted') return 0;
  let delivered = 0;
  for (const update of updates) {
    try {
      const alert = new NotificationImpl(
        update.kind === 'attention' ? 'Peyton needs your attention' : 'Peyton work completed',
        {
          body: `${update.workspace === 'work' ? 'Work' : 'Personal'} workspace · Open Peyton to review.`,
          tag: update.id
        }
      );
      alert.onclick = () => {
        onOpen(update.id);
        alert.close();
      };
      delivered++;
    } catch {
      /* Persistent Updates remains the fallback if desktop delivery fails. */
    }
  }
  return delivered;
}
export function createAutomationUI({
  state,
  $,
  escape,
  api,
  openDialog,
  refresh,
  notify,
  ticketDialog,
  runDialog,
  renderApp,
  modal,
  fileAccessFields
}) {
  const updateLimits = { work: 20, personal: 20 };
  let pendingPaid = null,
    approval = null,
    initialPoll = true;
  let seen = new Set();
  try {
    seen = new Set(JSON.parse(localStorage.getItem('peyton-updates-seen') || '[]'));
  } catch {
    /* Use an empty local receipt set. */
  }
  const activeJob = ticket =>
    (state.data.queue ?? []).find(
      job => job.ticketId === ticket.id && !['completed', 'cancelled'].includes(job.status)
    );
  const here = rows => rows.filter(row => row.workspace === state.workspace);
  const budgetCopy = html`<p class="hint">USD estimates use your confirmed per-million-token prices. Text calls allow up to 6,000 output tokens. Coding phases reserve an allowance for multiple requests. Unknown usage keeps its reservation. Your provider determines the final bill. Codex uses your subscription and its limits.</p>`;
  const waitingReview = ticket =>
    (ticket?.decisionReviews ?? []).some(review =>
      ['pending', 'awaiting_provider', 'running', 'ready', 'failed', 'interrupted'].includes(review.status)
    );
  const jobActions = job =>
    `<div class="actions">${job.status === 'awaiting_approval' ? `<button class="button primary" data-action="queue-approve" data-id="${job.id}">Review paid phase</button>` : ['paused', 'blocked'].includes(job.status) ? `<button class="button" data-action="queue-resume" data-id="${job.id}" ${waitingReview(state.data.tickets.find(t => t.id === job.ticketId)) ? 'disabled' : ''}>Review & resume</button>` : ''}${!['paused', 'completed', 'cancelled'].includes(job.status) ? `<button class="button" data-action="queue-pause" data-id="${job.id}">${job.status === 'running' ? 'Pause after phase' : 'Pause'}</button>` : ''}${!['completed', 'cancelled'].includes(job.status) ? `<button class="button danger" data-action="queue-cancel" data-id="${job.id}">${job.status === 'running' ? 'Cancel run & remove' : 'Remove from queue'}</button>` : ''}</div>`;
  function answeredPause(ticket) {
    const job = activeJob(ticket);
    return job?.status === 'paused' &&
      job.reason.includes('questions') &&
      ticket.questions.length > 0 &&
      ticket.questions.every(question => question.answer)
      ? job
      : null;
  }
  function questionHandoff(ticket) {
    const job = answeredPause(ticket);
    return job && waitingReview(ticket)
      ? '<p class="notice">Answers saved. Resolve Peyton’s decision assessment before resuming execution.</p>'
      : job
        ? `<div class="notice"><p>All answers are saved. The queue is still paused. Review the current plan and resume when ready; Peyton reviews saved answers before execution can resume.</p><button class="button primary" type="button" data-action="queue-resume" data-id="${job.id}" ${waitingReview(state.data.tickets.find(t => t.id === job.ticketId)) ? 'disabled' : ''}>Review & resume</button></div>`
        : '';
  }
  function ticketSummary(ticket) {
    const job = activeJob(ticket),
      spending = state.data.spending?.[ticket.id] ?? {};
    return `<section class="automation-summary"><div class="toolbar"><h2>Queue & spending</h2><button class="button" type="button" data-action="ticket-budget" data-id="${ticket.id}" ${state.data.runs.some(run => run.ticketId === ticket.id && run.status === 'running') ? 'disabled' : ''}>Set API budget</button></div><p>Estimated API budget ${usd(ticket.budgetUsd)} · recorded / reserved ${usd(spending.spentUsd)} · ${spending.inputTokens ?? 0} input / ${spending.outputTokens ?? 0} output tokens reported.</p>${spending.uncertainRuns ? `<p class="notice">${spending.uncertainRuns} paid attempt(s) have unknown usage; their reservations remain counted.</p>` : ''}${spending.unpricedRuns ? '<p class="notice">Earlier unpriced API runs are excluded from this estimate. Check the provider’s billing history.</p>' : ''}${job ? `<p><strong>${escape(job.status.replaceAll('_', ' '))}</strong> · ${escape((answeredPause(ticket) ? 'Answers saved. Choose Review & resume to continue.' : job.reason) || (job.mode === 'continue' ? 'Continuing through assigned phases' : 'One phase only'))}</p>${jobActions(job)}${waitingReview(ticket) ? '<p class="hint">Resolve the decision review in Questions & Decisions before resuming this queue.</p>' : ''}` : `<button class="button" type="button" data-action="queue-ticket" data-id="${ticket.id}" ${ticket.phases.every(phase => phase.status === 'completed') || state.data.runs.some(run => run.ticketId === ticket.id && run.status === 'running') ? 'disabled' : ''}>Add to task queue</button>`}<p class="hint">Queues pause for questions, manual work, failures, changed context, and every paid phase. Final acceptance is always yours.</p><button class="text-button" type="button" data-action="spending">Spending controls</button></section>`;
  }
  function queueView() {
    const jobs = here(state.data.queue ?? []),
      paused = state.data.queueSettings?.paused;
    const owner = new Map(todoList(state.data, { workspace: state.workspace }).map(row => [row.ticket.id, row]));
    const running = state.data.runs.find(r => r.status === 'running');
    const worker = state.data.projects.find(p => p.id === running?.projectId)?.workspace;
    return String(
      renderQueue({
        jobs: jobs.map(job => {
          const row = owner.get(job.ticketId);
          const kind = row?.kind;
          return {
            ...job,
            actions: jobActions(job),
            category: ['completed', 'cancelled'].includes(job.status)
              ? ''
              : job.manualPause
                ? [kind, 'Paused by you'].filter(Boolean).join(' · ')
                : kind
          };
        }),
        worker: worker && (worker === 'work' ? 'Work' : 'Personal'),
        space: state.workspace === 'work' ? 'Work' : 'Personal',
        paused,
        tickets: state.data.tickets
      })
    );
  }

  function spendingView() {
    const rates = state.data.billingRates ?? [],
      connected = Object.entries(state.data.connections ?? {}).filter(
        ([id, c]) => providerDisplay(id).metered && c?.available && c.model
      ),
      models = connected.map(([, c]) => modelPriceStatus(state.data, c.model)),
      pricing = models.find(p => p.status !== 'confirmed') ?? models[0] ?? modelPriceStatus(state.data),
      rows = [
        // A big published rise shows the new prices in the form; saving the form confirms them.
        ...rates.map(rate => (rate.pendingIncrease ? { ...rate, ...rate.pendingIncrease, previous: rate } : rate)),
        {
          model: rates.some(rate => rate.model === pricing.model) ? '' : pricing.model || '',
          inputUsd: '',
          outputUsd: ''
        }
      ];
    const prices = `${budgetCopy}${pricing.status !== 'confirmed' ? `<p class="notice" role="status">${escape(pricing.model || 'Selected model')}: ${pricing.status === 'missing' ? 'no confirmed price is saved' : 'the saved price needs confirmation'}. Confirm the current input and output prices below, then return to the ticket. Saving prices does not start or approve a paid call.</p>` : ''}<p>Paid API budgets start at $0. Set a ticket budget from the ticket, then approve each paid phase. Reviews, ticket guidance and Ask Peyton use separate allowances below.</p><p><a href="https://api-docs.deepseek.com/quick_start/pricing/" target="_blank" rel="noopener noreferrer">Check DeepSeek prices</a> or <a href="https://platform.claude.com/docs/en/about-claude/pricing" target="_blank" rel="noopener noreferrer">check Anthropic prices</a>. Use the highest applicable input cache-miss and output rates to avoid relying on discounts. Prices must match the exact model ID configured in Connections or selected for the run. Confirm current prices before saving.</p><section class="panel"><h2>Model prices</h2><p>Enter Anthropic prices manually and confirm them every 30 days. The price refresh covers only DeepSeek and OpenRouter.</p><p>Peyton fetches OpenRouter prices from its public model list and DeepSeek prices from its published pricing page, before each paid quote and at most once a day. A rise of more than 25% waits for you. Codex uses your ChatGPT subscription and has no per-token price.</p><button class="button" type="button" data-action="refresh-prices" ${state.data.active ? 'disabled' : ''}>Fetch current prices now</button></section><form id="billing-rates-form" action="/api/billing/rates" method="post"><h2>Paid model prices · USD per million tokens</h2>${rows.map((rate, index) => `<fieldset class="assignment-fieldset" data-rate-row><legend>Model price ${index + 1}</legend><div class="field"><label for="price-model-${index}">Model ID</label><input id="price-model-${index}" name="model-${index}" value="${escape(rate.model)}" placeholder="Exact API model ID" maxlength="100"></div><div class="form-grid"><div class="field"><label for="price-input-${index}">Input cache-miss price</label><input id="price-input-${index}" name="input-${index}" type="number" min="0.000001" max="10000" step="0.000001" value="${escape(rate.inputUsd)}"></div><div class="field"><label for="price-output-${index}">Output price</label><input id="price-output-${index}" name="output-${index}" type="number" min="0.000001" max="10000" step="0.000001" value="${escape(rate.outputUsd)}"></div></div>${rate.previous ? `<p class="notice" role="status">The published price rose from ${usd(rate.previous.inputUsd)} / ${usd(rate.previous.outputUsd)} to ${usd(rate.inputUsd)} / ${usd(rate.outputUsd)} per million input / output tokens. Paid work on this model is paused until you save these prices.</p>` : ''}${rate.confirmedAt ? `<p class="hint">${rate.source && rate.source !== 'owner' && !rate.previous ? `Fetched from ${escape(rate.source === 'openrouter' ? 'OpenRouter’s model list' : 'DeepSeek’s pricing page')} ${escape(new Date(rate.fetchedAt ?? rate.confirmedAt).toLocaleString())} · refreshed automatically before paid work` : `Confirmed ${escape(new Date(rate.confirmedAt).toLocaleString())} · expires after 30 days`}. Clear the model ID to remove this price.</p>` : ''}<div class="field"><label for="price-cache-${index}">Cached input price · optional</label><input id="price-cache-${index}" name="cache-${index}" type="number" min="0" max="10000" step="0.000001" value="${escape(rate.cacheInputUsd ?? '')}"><p class="hint">Leave blank to keep a conservative input-price estimate. Reservations always use the full input price.</p></div></fieldset>`).join('')}<div class="checkbox"><input id="confirm-prices" type="checkbox" required><label for="confirm-prices">I checked these prices against the provider’s current pricing.</label></div><button class="button primary" type="submit" ${state.data.active ? 'disabled' : ''}>Save confirmed prices</button></form>`;
    const usage = state.data.aiUsage?.[state.workspace];
    const review = reviewerFor(state);
    const tickets = here(state.data.tickets);
    const funded = t => t.budgetUsd > 0 || state.data.spending?.[t.id]?.spentUsd > 0;
    const budget = t =>
      html`<article class="list-row"><button class="text-button" data-action="ticket" data-id="${t.id}">${t.title}</button><span>${usd(state.data.spending?.[t.id]?.spentUsd)} recorded / reserved of ${usd(t.budgetUsd)}</span></article>`;
    const unused = tickets.filter(t => !funded(t));
    return html`${pageHeading('Spending controls', 'Usage and ticket budgets are for this Space. Review settings apply to this Space. Prices apply to this installation.')}
 <section class="panel"><h2>${usd(usage?.total?.apiUsd)} estimated / reserved · all time</h2>
 ${(models.length ? models : [pricing]).map(p => html`<p>${p.model || 'Selected model'} · ${p.status === 'confirmed' ? 'Price confirmed' : 'Price ' + p.status + ' · check before paid work'}</p>`)}
 <p>Automatic review and guidance · ${usd(review?.deepseekMaxUsdPerTicket ?? 0.25)} per ticket · Ask Peyton · ${usd(review?.chatMaxUsdPerProjectDay ?? 0.25)} per project per day</p></section>
 <details class="context-disclosure"><summary>Prices & paid approvals · ${pricing.status}</summary>${raw(prices)}</details>
 <details class="context-disclosure"><summary>Review & Ask Peyton allowances</summary>${reviewerForm(state)}</details>
 ${projectSpending(state)}
 <details class="context-disclosure"><summary>AI usage by project & phase</summary>${raw(usageMarkup(usage, state.data.projects, escape))}</details>
 <details class="context-disclosure"><summary>Model comparisons & benchmarks</summary>${raw(learningMarkup(state.data.learning?.[state.workspace]))}${raw(benchmarkMarkup(state.data.benchmarks?.[state.workspace], escape))}</details>
 <h2>Ticket budgets</h2>${tickets.filter(funded).map(budget)}
 ${!tickets.length && html`<p>No tickets in this Space.</p>`}
 ${unused.length > 0 && html`<details class="context-disclosure"><summary>Tickets without a budget or spend · ${unused.length}</summary>${unused.map(budget)}</details>`}`;
  }
  function updatesView() {
    const updates = here(state.data.notifications ?? []).toReversed();
    // The one-click file Allow shows once per ticket, on its newest update.
    const offered = new Set();
    const fileAllow = update => {
      const ticket = update.ticketId && state.data.tickets.find(t => t.id === update.ticketId);
      if (!ticket || offered.has(ticket.id)) return '';
      const markup = ownerFileMarkup(ticket, { primary: false });
      if (markup) offered.add(ticket.id);
      return markup;
    };
    const supported = 'Notification' in window && window.isSecureContext;
    const enabled =
      localStorage.getItem('peyton-desktop-alerts') === 'on' && supported && Notification.permission === 'granted';
    return String(
      renderUpdates({
        updates,
        fileAllow,
        limit: updateLimits[state.workspace],
        supported,
        enabled
      })
    );
  }

  function queueDialog(key) {
    const ticket = state.data.tickets.find(t => t.id === key);
    const next = ticket.phases.find(phase => phase.status !== 'completed');
    const ask = projectAutonomy(state.data.projects.find(p => p.id === ticket.projectId)) === 'L0';
    openDialog(
      'queue-ticket',
      key,
      `Queue: ${ticket.title}`,
      `<form id="queue-form" action="/api/queue" method="post"><fieldset><legend>How far should Peyton continue?</legend><div class="checkbox"><input id="queue-one" type="radio" name="mode" value="one" ${ask ? 'checked' : ''}><label for="queue-one">Run the next phase only</label></div><div class="checkbox"><input id="queue-continue" type="radio" name="mode" value="continue" ${ask ? 'disabled' : 'checked'}><label for="queue-continue">Continue through the assigned phases</label></div>${ask ? '<p class="hint">This project is set to L0 · Ask, so Peyton pauses after every phase. Change it in Project context.</p>' : ''}</fieldset><ol>${ticket.phases
        .filter(phase => phase.status !== 'completed')
        .map(
          phase =>
            `<li>${escape(phase.name)} · ${escape(phase.assignment?.provider ?? ticket.provider ?? 'manual')}${phase.assignment?.model ? ` · ${escape(phase.assignment.model)}` : ''}</li>`
        )
        .join(
          ''
        )}</ol><p class="notice">Uses the saved phase assignments. Save ticket and plan changes first. Questions, errors, manual phases and paid approvals pause this ticket. Final deliverables always await your acceptance.</p>${fileAccessFields(
        state.data.projects.find(p => p.id === ticket.projectId),
        'queue-access',
        providerDisplay(next?.assignment?.provider ?? ticket.provider).toolLoop
      )}<p class="hint">The queue runs on this Mac while Peyton is running, even if you close the browser. Restarting Peyton requires explicit resumption.</p><button class="button primary" type="submit">Add ticket to queue</button></form>`
    );
  }
  function approvalBody(quote, key) {
    if (providerDisplay(quote.provider).toolLoop) {
      const job = state.data.queue?.find(item => item.id === key);
      const ticket = state.data.tickets.find(item => item.id === job?.ticketId);
      const provider = providerName(quote.provider);
      return html`
        ${ticket && html`<p><strong>${ticket.title}</strong></p>`}
        <p>Model · ${quote.model}</p>
        ${
          quote.toolLoop
            ? html`
          <p>Claude can read and edit a screened copy of the project. Peyton sends requested file text and test results to ${provider}. Keep secrets out of the project folder.</p>
          <p>Only Node (<code>node --test</code>) and Python (<code>unittest</code>) tests are available. Claude cannot run arbitrary commands. Peyton applies changes only after tests pass on the final edit.</p>
          <p>This phase allows up to <strong>${quote.maxRequests} API requests</strong> with a combined allowance of ${quote.inputTokenAllowance.toLocaleString('en-US')} input tokens and ${quote.maxOutputTokens.toLocaleString('en-US')} output tokens.</p>`
            : html`<p>One text request with up to ${quote.maxOutputTokens.toLocaleString('en-US')} output tokens. Claude cannot open files, make changes or run tests.</p>`
        }
        <p>Estimated reservation · <strong>${usd(quote.reservationUsd)}</strong>. Available API budget · ${usd(quote.remainingUsd)}.</p>
        <p class="hint">This estimate uses your confirmed prices. Unknown usage keeps its reservation. Your provider determines the final bill.</p>
        <div class="checkbox"><input id="approve-paid" name="approvePaid" type="checkbox" required><label for="approve-paid">${
          quote.toolLoop
            ? `Approve file access, edits, tests and paid ${provider} requests for this phase.`
            : `Approve this paid ${provider} call up to the displayed estimated reservation.`
        }</label></div>
        <button class="button primary" type="submit" ${!quote.affordable && 'disabled'}>Approve & start paid phase</button>
        ${!quote.affordable && html`<p class="error">Increase the API budget before approving.</p>`}`;
    }
    return `<p>Conservative reservation for this call: <strong>${usd(quote.reservationUsd)}</strong>. Available estimated API budget: ${usd(quote.remainingUsd)}.</p><p>Model: ${escape(quote.model)} · ${quote.agentic ? `allowance of ${quote.inputTokenAllowance.toLocaleString()} input and ${quote.maxOutputTokens.toLocaleString()} output tokens across the phase. This is an estimate, not a hard cap: the spending limit on your provider key is the hard stop, and the actual cost is recorded afterwards.` : `maximum ${quote.maxOutputTokens} output tokens.`}</p>${budgetCopy}<p class="notice">This approval is for this phase and current request only. Changes to the request, price or budget require a fresh approval.</p><div class="checkbox"><input id="approve-paid" name="approvePaid" type="checkbox" required><label for="approve-paid">Approve this paid ${escape(providerName(quote.provider))} call up to the displayed estimated reservation.</label></div><button class="button primary" type="submit" ${quote.affordable ? '' : 'disabled'}>Approve & start paid phase</button>${!quote.affordable ? '<p class="error">Increase the ticket API budget before approving.</p>' : ''}`;
  }
  async function handleAction(action, key) {
    if (action === 'review-display') {
      const current = () =>
        state.data.objectives.find(
          row => row.workspace === state.workspace && row.id === key && row.status === 'awaiting_display'
        );
      const row = current();
      if (!row?.displayReview) throw Error('Open the latest display question.');
      const comparison = await api('/api/projects/' + row.projectId + '/objectives', {
        workspace: state.workspace,
        previewDisplay: row.id,
        updatedAt: row.updatedAt,
        proposal: row.displayReview.proposal
      });
      if (comparison.rechecking) {
        await refresh();
        notify('The comparison expired. Peyton will check the update again.');
      } else if (current()?.updatedAt === row.updatedAt) {
        openDialog('display', row.id, 'Compare saved items', displayComparison(row, comparison));
      }
      return true;
    }
    if (action === 'more-updates') {
      updateLimits[state.workspace] += 20;
      renderApp();
      const more = document.querySelector('[data-action=more-updates]');
      (more ?? document.querySelector('#page-title')).focus({ preventScroll: true });
      return true;
    }
    if (action === 'refresh-prices') {
      const { results } = await api('/api/billing/rates/refresh', {});
      await refresh();
      const count = status => results.filter(r => r.status === status).length;
      const missing = results.filter(r => r.status === 'unavailable');
      notify(
        `Prices fetched: ${count('added') + count('updated')} updated, ${count('unchanged')} unchanged${count('increase_pending') ? `, ${count('increase_pending')} rose more than 25% and need your review` : ''}${missing.length ? `. No published price for ${missing.map(r => r.model).join(', ')}` : ''}.`
      );
    } else if (action === 'queue-ticket') queueDialog(key);
    else if (action === 'ticket-budget') {
      const ticket = state.data.tickets.find(t => t.id === key);
      openDialog(
        'budget',
        key,
        `API budget: ${ticket.title}`,
        `<form id="budget-form"><div class="field"><label for="ticket-budget">Estimated API budget · USD</label><input id="ticket-budget" name="budgetUsd" type="number" min="0" max="10000" step="0.000001" value="${escape(ticket.budgetUsd ?? 0)}" required></div>${budgetCopy}<button class="button primary" type="submit">Save API budget</button></form>`
      );
    } else if (action === 'spending') {
      modal.close();
      state.view = 'spending';
      renderApp();
    } else if (action === 'queue-toggle') {
      await api('/api/queue/settings', { paused: !state.data.queueSettings?.paused });
      await refresh();
    } else if (action === 'queue-resume') {
      const job = state.data.queue.find(job => job.id === key),
        ticket = state.data.tickets.find(t => t.id === job.ticketId);
      openDialog(
        'queue-resume',
        key,
        `Resume: ${ticket?.title ?? 'queued ticket'}`,
        `<form id="queue-resume-form"><p>Resume using the ticket’s current requirements, project context and saved phase assignments.</p><p class="notice">${escape(job.reason)}</p><p>Mode: ${job.mode === 'continue' ? 'Continue through assigned phases' : 'One phase only'}. Folder access: ${job.accessMode === 'inherit' ? 'inherit current project setting' : (job.accessMode ?? (job.allowEdits ? 'read-write' : 'read-only'))}.</p><button class="button primary" type="submit">Resume with current plan</button></form>`
      );
    } else if (['queue-pause', 'queue-cancel'].includes(action)) {
      await api(`/api/queue/${key}/${action.slice(6)}`, {});
      await refresh();
      if (modal.open && state.dialog.kind === 'ticket') ticketDialog(state.dialog.key);
    } else if (action === 'queue-approve') {
      approval = { key, quote: await api(`/api/queue/${key}/estimate`, {}) };
      openDialog(
        'queue-approve',
        key,
        approval.quote.toolLoop ? 'Review paid coding phase' : 'Review paid phase',
        String(html`<form id="queue-approval-form">${raw(approvalBody(approval.quote, key))}</form>`)
      );
    } else if (action === 'updates-read' || action === 'update-read') {
      await api('/api/notifications/read', {
        ids:
          action === 'update-read'
            ? [key]
            : here(state.data.notifications ?? [])
                .filter(u => !u.readAt)
                .map(u => u.id)
                .slice(0, 1000)
      });
      await refresh();
    } else if (action === 'open-update') {
      const update = state.data.notifications.find(u => u.id === key);
      await api('/api/notifications/read', { ids: [key] });
      await refresh();
      state.workspace = update.workspace;
      localStorage.setItem('peyton-space', update.workspace);
      state.projectId = '';
      renderApp();
      if (update.ticketId && state.data.tickets.some(t => t.id === update.ticketId)) ticketDialog(update.ticketId);
      else if (update.runId && state.data.runs.some(r => r.id === update.runId)) runDialog(update.runId);
      else notify('This work is in Trash. Restore it there to open its details.');
    } else if (action === 'desktop-enable') {
      if (!('Notification' in window) || !window.isSecureContext) {
        notify('Desktop alerts are unavailable here. Updates are still saved in Peyton.');
        return true;
      }
      const permission = await Notification.requestPermission();
      localStorage.setItem('peyton-desktop-alerts', permission === 'granted' ? 'on' : 'off');
      renderApp();
      notify(
        permission === 'granted'
          ? 'Desktop alerts enabled for this browser.'
          : 'Desktop alerts were not enabled. Updates remain in Peyton.'
      );
    } else if (action === 'desktop-disable') {
      localStorage.setItem('peyton-desktop-alerts', 'off');
      renderApp();
    } else return false;
    return true;
  }
  async function handleSubmit(form, values, dialog) {
    if (await submitObjective(form, values, state, api)) {
      form.reset();
      if (dialog.kind === 'display') modal.close();
      await refresh();
      if (values.approveDisplay || (values.cancel && values.proposal)) {
        notify(
          values.approveDisplay ? 'Peyton will recheck the update before switching.' : 'The current version stays live.'
        );
        return true;
      }
      notify(
        values.startWeekly === 'yes'
          ? 'Weekly improvements are on. Peyton will wait at least seven days before choosing an update.'
          : values.stopOwnership === 'yes'
            ? 'Future improvements stopped. Current work and checks continue.'
            : values.dismissIdea === 'yes'
              ? 'Peyton will skip that suggestion.'
              : values.acceptDelivery === 'yes'
                ? 'Your acceptance has been recorded.'
                : values.feedback === 'yes'
                  ? 'Feedback received. Peyton will build and verify the next version.'
                  : form.dataset.site
                    ? 'Private app updated.'
                    : values.retry
                      ? 'Retrying deployment.'
                      : values.cancel
                        ? 'Goal removed.'
                        : 'Goal queued. Peyton will start when ready.'
      );
      return true;
    }
    if (await submitProjectSpending(form, values, state, api)) {
      await refresh();
      notify('Project spending updated.');
      return true;
    }
    if (form.id === 'execute-form') {
      await api('/api/queue', {
        ticketId: dialog.key,
        mode: values.mode ?? 'continue',
        provider: values.provider,
        model: values.model,
        effort: values.effort,
        accessMode: values.accessMode ?? (providerDisplay(values.provider).toolLoop ? 'read-only' : 'inherit')
      });
      await refresh();
      ticketDialog(dialog.key);
      notify(
        values.mode === 'one'
          ? 'Next phase queued. It will pause afterward.'
          : 'Ticket queued. Peyton will continue through assigned phases unless it needs your input or approval.'
      );
    } else if (form.id === 'queue-form') {
      await api('/api/queue', { ticketId: dialog.key, mode: values.mode, accessMode: values.accessMode ?? 'inherit' });
      modal.close();
      state.view = 'queue';
      await refresh();
      notify('Ticket added to queue.');
    } else if (form.id === 'budget-form') {
      await api(`/api/tickets/${dialog.key}/budget`, { budgetUsd: Number(values.budgetUsd) });
      await refresh();
      ticketDialog(dialog.key);
    } else if (form.id === 'review-settings-form') {
      await api('/api/review/settings', {
        workspace: state.workspace,
        allowPaidDecisions: values.allowPaidDecisions === 'on',
        enabled: values.enabled === 'on',
        provider: values.provider,
        deepseekMaxUsdPerTicket: Number(values.deepseekMaxUsdPerTicket),
        chatMaxUsdPerProjectDay: Number(values.chatMaxUsdPerProjectDay)
      });
      await refresh();
      notify('Review settings saved.');
    } else if (form.id === 'billing-rates-form') {
      const rates = [...form.querySelectorAll('[data-rate-row]')]
        .map((row, i) => ({
          model: values[`model-${i}`]?.trim(),
          inputUsd: Number(values[`input-${i}`]),
          outputUsd: Number(values[`output-${i}`]),
          ...(values[`cache-${i}`]?.trim() ? { cacheInputUsd: Number(values[`cache-${i}`]) } : {})
        }))
        .filter(rate => rate.model);
      await api('/api/billing/rates', { rates });
      await refresh();
      notify('Prices confirmed for 30 days.');
    } else if (form.id === 'queue-resume-form') {
      await api(`/api/queue/${dialog.key}/resume`, {});
      modal.close();
      state.view = 'queue';
      await refresh();
    } else if (form.id === 'queue-approval-form') {
      await api(`/api/queue/${approval.key}/approve`, {
        approvePaid: values.approvePaid === 'on',
        maxUsd: approval.quote.reservationUsd,
        quoteKey: approval.quote.quoteKey,
        expectedUpdatedAt: approval.quote.expectedUpdatedAt
      });
      modal.close();
      state.view = 'queue';
      await refresh();
    } else if (form.id === 'paid-run-form') {
      const run = await api('/api/runs', {
        ...pendingPaid.input,
        approvePaid: values.approvePaid === 'on',
        approvedMaxUsd: pendingPaid.quote.reservationUsd,
        quoteKey: pendingPaid.quote.quoteKey
      });
      pendingPaid = null;
      await refresh();
      runDialog(run.id);
    } else if (['scope-form', 'decision-form'].includes(form.id) && providerDisplay(values.provider).metered) {
      const input = {
        ...values,
        type: form.id === 'scope-form' ? 'scope' : form.id === 'decision-form' ? 'decision' : 'execute',
        ...(dialog.kind === 'ticket' ? { ticketId: dialog.key } : {}),
        allowEdits: false,
        paidLimitUsd: Number(values.paidLimitUsd ?? 0)
      };
      const quote = await api('/api/runs/quote', input);
      pendingPaid = { input, quote };
      openDialog(
        'paid-run',
        dialog.key,
        `Review paid ${providerName(values.provider)} call`,
        `<form id="paid-run-form">${input.startAfterScope ? html`<p class="notice">After planning, Peyton will automatically create up to 12 tickets, edit private copies, run tests and request independent review. This estimate covers planning only. Execution and review use your separate saved limits.</p>` : ''}${approvalBody(quote)}</form>`
      );
    } else return false;
    return true;
  }
  function onPoll() {
    const updates = state.data.notifications ?? [];
    const fresh = initialPoll ? [] : freshUpdates(updates, seen);
    initialPoll = false;
    for (const update of updates) seen.add(update.id);
    localStorage.setItem('peyton-updates-seen', JSON.stringify([...seen].slice(-2000)));
    deliverDesktopUpdates(fresh, {
      enabled: localStorage.getItem('peyton-desktop-alerts') === 'on',
      NotificationImpl: 'Notification' in window ? Notification : null,
      onOpen: key => {
        window.focus();
        handleAction('open-update', key).catch(error => notify(error.message));
      }
    });
  }
  return { ticketSummary, questionHandoff, queueView, spendingView, updatesView, handleAction, handleSubmit, onPoll };
}
