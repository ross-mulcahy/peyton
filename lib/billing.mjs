import { projectApproval } from './project-allowance.mjs';
import { normalizedUsage } from './ai-usage.mjs';
import { createHash } from 'node:crypto';
import { fail, now } from './store.mjs';
import { capabilities, meteredProviders } from './providers.mjs';
export const deepseekSystem =
  'Return a valid JSON object matching the supplied schema. Never invent file changes, tool results, or citations.';
export const maxOutputTokens = 6000;
// A fetched price rise above this share of the confirmed price needs the owner's confirmation.
export const PRICE_RISE_LIMIT = 0.25;
// A metered provider that works in the Codex harness (OpenRouter) makes many model calls per phase, so its
// reservation is a token allowance, not one prompt. Its real cost is recorded afterwards from reported usage; the
// provider key's own spending limit is the hard stop.
export const agenticAllowance = Object.freeze({ inputTokens: 1_500_000, outputTokens: 60_000 });
// The direct API worker shares one approval across a bounded series of tool
// results. These are aggregate ceilings, including repeated message history.
export const anthropicAllowance = Object.freeze({ inputTokens: 500_000, outputTokens: 30_000, maxRequests: 12 });
const money = value => Math.ceil((value - 1e-12) * 1e6) / 1e6 || 0;
export function amount(value, label = 'Budget') {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 10000)
    throw fail(`${label} must be a USD amount between 0 and 10000.`);
  return money(value);
}
export function createBilling(store) {
  const rates = () => {
    try {
      return store.get('local_settings', 'billing').rates ?? [];
    } catch {
      return [];
    }
  };
  function saveRates(input) {
    if (!Array.isArray(input.rates) || input.rates.length > 50) throw fail('Use up to 50 model prices.');
    const normalized = input.rates.map(rate => {
      if (!rate || typeof rate.model !== 'string' || !rate.model.trim() || rate.model.length > 100)
        throw fail('Enter a model ID for each price.');
      const inputUsd = amount(rate.inputUsd, 'Input price'),
        outputUsd = amount(rate.outputUsd, 'Output price');
      if (!inputUsd || !outputUsd) throw fail('Enter positive prices per million tokens.');
      const cacheInputUsd =
        rate.cacheInputUsd === undefined || rate.cacheInputUsd === ''
          ? undefined
          : amount(rate.cacheInputUsd, 'Cached input price');
      if (cacheInputUsd !== undefined && cacheInputUsd > inputUsd)
        throw fail('Cached input price must not exceed the input price.');
      return {
        model: rate.model.trim(),
        inputUsd,
        outputUsd,
        ...(cacheInputUsd !== undefined ? { cacheInputUsd } : {}),
        source: 'owner',
        confirmedAt: now()
      };
    });
    if (new Set(normalized.map(rate => rate.model)).size !== normalized.length)
      throw fail('Model prices must be distinct.');
    store.put('local_settings', { id: 'billing', rates: normalized });
    return rates();
  }
  function usage(ticketId) {
    return summarize(store.where('runs', 'ticketId', ticketId, { includeDeleted: true }));
  }
  // Spending for every ticket from one list of runs, for the board snapshot.
  function usageByTicket(runs) {
    const groups = new Map();
    for (const run of runs)
      if (run.ticketId) {
        if (!groups.has(run.ticketId)) groups.set(run.ticketId, []);
        groups.get(run.ticketId).push(run);
      }
    return ticketId => summarize(groups.get(ticketId) ?? []);
  }
  function summarize(runs) {
    return {
      spentUsd: money(runs.reduce((sum, run) => sum + (run.billing?.accountedUsd ?? 0), 0)),
      uncertainRuns: runs.filter(run => run.billing?.uncertain).length,
      unpricedRuns: runs.filter(run => meteredProviders.includes(run.provider) && !run.billing).length,
      inputTokens: runs.reduce((sum, run) => sum + (run.usage?.inputTokens ?? 0), 0),
      outputTokens: runs.reduce((sum, run) => sum + (run.usage?.outputTokens ?? 0), 0)
    };
  }
  // A price fetched from the provider's published source. New or lower prices, and rises up to 25%, apply at once;
  // a bigger rise waits for the owner (pendingIncrease) and blocks paid calls on that model until confirmed.
  function applyFetchedRate(model, fetched, { source, url }) {
    const current = rates();
    const existing = current.find(rate => rate.model === model);
    const next = {
      model,
      inputUsd: amount(fetched.inputUsd, 'Input price'),
      outputUsd: amount(fetched.outputUsd, 'Output price'),
      ...(fetched.cacheInputUsd !== undefined
        ? { cacheInputUsd: amount(fetched.cacheInputUsd, 'Cached input price') }
        : {}),
      source,
      sourceUrl: url,
      fetchedAt: now()
    };
    const same =
      existing &&
      existing.inputUsd === next.inputUsd &&
      existing.outputUsd === next.outputUsd &&
      existing.cacheInputUsd === next.cacheInputUsd;
    const rise =
      existing &&
      !same &&
      (next.inputUsd > existing.inputUsd * (1 + PRICE_RISE_LIMIT) ||
        next.outputUsd > existing.outputUsd * (1 + PRICE_RISE_LIMIT));
    let status, value;
    if (rise) {
      status = 'increase_pending';
      value = { ...existing, pendingIncrease: next };
    } else {
      status = !existing ? 'added' : same ? 'unchanged' : 'updated';
      value = { ...next, confirmedAt: now(), ...(same && existing.source === 'owner' ? { source: 'owner' } : {}) };
    }
    const list = existing ? current.map(rate => (rate.model === model ? value : rate)) : [...current, value];
    if (list.length > 50) throw fail('Too many saved model prices. Remove unused ones in Spending controls.');
    store.put('local_settings', { id: 'billing', rates: list });
    return { status, rate: value };
  }
  function confirmedRate(model) {
    const rate = rates().find(rate => rate.model === model);
    if (rate?.pendingIncrease)
      throw fail(
        `The published price for ${model} rose by more than ${PRICE_RISE_LIMIT * 100}% since it was last confirmed. Review it in Spending controls before paid work continues.`,
        409
      );
    if (
      !rate ||
      !Number.isFinite(Date.parse(rate.confirmedAt)) ||
      Date.parse(rate.confirmedAt) > Date.now() + 60000 ||
      Date.now() - Date.parse(rate.confirmedAt) > 30 * 86400000
    )
      throw fail('Confirm current prices for this model in Spending controls. Prices expire after 30 days.', 409);
    return rate;
  }
  // Reviews, ticket guidance and opted-in decision assessments share a single
  // per-ticket allowance, including actual charges and unresolved reservations.
  function reviewReservation({ model, prompt, ticket, allowanceUsd }) {
    const rate = confirmedRate(model);
    const inputTokenAllowance = Buffer.byteLength(prompt + deepseekSystem, 'utf8') + 4096;
    const reservationUsd = money((inputTokenAllowance * rate.inputUsd + maxOutputTokens * rate.outputUsd) / 1e6);
    const spentUsd = money(
      store
        .where('runs', 'ticketId', ticket.id, { includeDeleted: true })
        .filter(run => ['review', 'guidance', 'decision'].includes(run.type) && run.billing)
        .reduce((sum, run) => sum + (run.billing.accountedUsd ?? run.billing.reservationUsd ?? 0), 0)
    );
    const allowance = amount(allowanceUsd, 'Review allowance');
    if (spentUsd + reservationUsd > allowance + 1e-9) return null;
    return {
      currency: 'USD',
      model,
      rate,
      inputTokenAllowance,
      maxOutputTokens,
      reservationUsd,
      approvedAt: now(),
      approvedMaxUsd: reservationUsd,
      approval: 'automatic-review-allowance',
      allowanceUsd: allowance,
      spentBeforeUsd: spentUsd,
      accountedUsd: reservationUsd,
      uncertain: true
    };
  }
  // Ask Peyton questions are not about one ticket, so they have their own allowance per project per rolling day.
  function chatReservation({ model, prompt, projectId, allowanceUsd }) {
    const rate = confirmedRate(model);
    const inputTokenAllowance = Buffer.byteLength(prompt + deepseekSystem, 'utf8') + 4096;
    const outputTokens = 1500;
    const reservationUsd = money((inputTokenAllowance * rate.inputUsd + outputTokens * rate.outputUsd) / 1e6);
    const since = Date.now() - 86400000;
    const spentUsd = money(
      store
        .where('runs', 'projectId', projectId, { includeDeleted: true })
        .filter(run => run.type === 'chat' && run.billing && Date.parse(run.startedAt) >= since)
        .reduce((sum, run) => sum + (run.billing.accountedUsd ?? run.billing.reservationUsd ?? 0), 0)
    );
    const allowance = amount(allowanceUsd, 'Ask Peyton allowance');
    if (spentUsd + reservationUsd > allowance + 1e-9) return null;
    return {
      currency: 'USD',
      model,
      rate,
      inputTokenAllowance,
      maxOutputTokens: outputTokens,
      reservationUsd,
      approvedAt: now(),
      approvedMaxUsd: reservationUsd,
      approval: 'automatic-chat-allowance',
      allowanceUsd: allowance,
      spentBeforeUsd: spentUsd,
      accountedUsd: reservationUsd,
      uncertain: true
    };
  }
  function quote({
    provider,
    model,
    prompt,
    ticket,
    limitUsd,
    allowEdits = false,
    type = 'execute',
    folder = '',
    automaticPlan = undefined
  }) {
    if (!meteredProviders.includes(provider)) return { currency: 'USD', reservationUsd: 0, subscription: true };
    const rate = confirmedRate(model);
    const worker = capabilities(provider);
    const toolLoop = worker.toolLoop && type === 'execute' && allowEdits;
    const agentic = worker.localFiles && (!worker.toolLoop || toolLoop);
    const limits = toolLoop ? anthropicAllowance : agenticAllowance;
    const inputTokenAllowance = agentic
      ? limits.inputTokens
      : Buffer.byteLength(prompt + deepseekSystem, 'utf8') + 4096;
    const outputAllowance = agentic ? limits.outputTokens : maxOutputTokens;
    // A previous text approval cannot unlock a folder, a different ticket or
    // a larger allowance. Keep the path private inside the approval digest.
    const grant = toolLoop ? { folder, ticketId: ticket?.id, revision: ticket?.revision, limits } : undefined;
    const reservationUsd = money((inputTokenAllowance * rate.inputUsd + outputAllowance * rate.outputUsd) / 1e6);
    const spent = ticket ? usage(ticket.id).spentUsd : 0;
    const budget = amount(ticket?.budgetUsd ?? limitUsd ?? 0);
    const quoteKey = createHash('sha256')
      .update(JSON.stringify({ provider, prompt, model, rate, budget, spent, grant, automaticPlan }))
      .digest('hex');
    return {
      quoteKey,
      currency: 'USD',
      provider,
      model,
      reservationUsd,
      rate,
      inputTokenAllowance,
      maxOutputTokens: outputAllowance,
      ...(agentic ? { agentic: true } : {}),
      ...(toolLoop ? { toolLoop: true, maxRequests: anthropicAllowance.maxRequests } : {}),
      remainingUsd: money(Math.max(0, budget - spent)),
      affordable: spent + reservationUsd <= budget + 1e-9
    };
  }
  function prepare(run, prompt, input, ticket) {
    if (!meteredProviders.includes(run.provider)) return null;
    const bill = quote({
      provider: run.provider,
      model: run.model,
      prompt,
      ticket,
      limitUsd: input.paidLimitUsd,
      type: run.type,
      allowEdits: run.allowEdits,
      automaticPlan: run.automaticPlan,
      folder: run.fileAccess?.path
    });
    if (!('quoteKey' in bill)) return null;
    if (input.approvePaid !== true)
      throw fail(
        `Approve this paid ${capabilities(run.provider).label} call before starting. Peyton never switches to a paid provider silently.`,
        409
      );
    if (input.quoteKey !== bill.quoteKey)
      throw fail('The request, price, or budget changed. Review a new estimate.', 409);
    const approved = amount(input.approvedMaxUsd, 'Approved reservation');
    if (!bill.affordable && !input[projectApproval])
      throw fail('The estimated API budget cannot cover this call. Increase the ticket budget or use Codex.', 409);
    if (approved + 1e-9 < bill.reservationUsd)
      throw fail('The call estimate changed. Review and approve the new estimate.', 409);
    return { ...bill, approvedAt: now(), approvedMaxUsd: approved, accountedUsd: bill.reservationUsd, uncertain: true };
  }
  function finish(run) {
    const event = (run.events ?? []).findLast(event => event.type === 'usage' && event.usage);
    const raw = event?.usage;
    const usage = normalizedUsage(raw);
    let billing = run.billing;
    if (billing && usage) {
      const cached = usage.cachedInputTokens ?? 0,
        cachePrice = billing.rate.cacheInputUsd ?? billing.rate.inputUsd;
      // OpenRouter reports what the call cost; otherwise estimate from the confirmed rates.
      const reported = typeof raw?.cost === 'number' && Number.isFinite(raw.cost) && raw.cost >= 0 ? raw.cost : null;
      billing = {
        ...billing,
        accountedUsd: money(
          reported ??
            ((usage.inputTokens - cached) * billing.rate.inputUsd +
              cached * cachePrice +
              usage.outputTokens * billing.rate.outputUsd) /
              1e6
        ),
        uncertain: false,
        costEstimated:
          reported === null &&
          (usage.cachedInputTokens === undefined || (cached > 0 && billing.rate.cacheInputUsd === undefined))
      };
    }
    return { ...run, ...(usage ? { usage } : {}), ...(billing ? { billing } : {}) };
  }
  return {
    rates,
    saveRates,
    confirmedRate,
    applyFetchedRate,
    usage,
    usageByTicket,
    quote,
    prepare,
    finish,
    reviewReservation,
    chatReservation
  };
}
