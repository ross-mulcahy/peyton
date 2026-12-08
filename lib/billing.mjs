import { normalizedUsage } from './ai-usage.mjs';
import { createHash } from 'node:crypto';
import { fail, now } from './store.mjs';
export const deepseekSystem =
  'Return a valid JSON object matching the supplied schema. Never invent file changes, tool results, or citations.';
export const maxOutputTokens = 6000;
const money = value => Math.ceil((value - 1e-12) * 1e6) / 1e6;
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
    if (!Array.isArray(input.rates) || input.rates.length > 20) throw fail('Use up to 20 model prices.');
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
      unpricedRuns: runs.filter(run => run.provider === 'deepseek' && !run.billing).length,
      inputTokens: runs.reduce((sum, run) => sum + (run.usage?.inputTokens ?? 0), 0),
      outputTokens: runs.reduce((sum, run) => sum + (run.usage?.outputTokens ?? 0), 0)
    };
  }
  function confirmedRate(model) {
    const rate = rates().find(rate => rate.model === model);
    if (
      !rate ||
      !Number.isFinite(Date.parse(rate.confirmedAt)) ||
      Date.parse(rate.confirmedAt) > Date.now() + 60000 ||
      Date.now() - Date.parse(rate.confirmedAt) > 30 * 86400000
    )
      throw fail(
        'Confirm current DeepSeek prices for this model in Spending controls. Prices expire after 30 days.',
        409
      );
    return rate;
  }
  // Independent reviews may spend automatically, but only within the owner's per-ticket review allowance.
  function reviewReservation({ model, prompt, ticket, allowanceUsd }) {
    const rate = confirmedRate(model);
    const inputTokenAllowance = Buffer.byteLength(prompt + deepseekSystem, 'utf8') + 4096;
    const reservationUsd = money((inputTokenAllowance * rate.inputUsd + maxOutputTokens * rate.outputUsd) / 1e6);
    const spentUsd = money(
      store
        .where('runs', 'ticketId', ticket.id, { includeDeleted: true })
        .filter(run => run.type === 'review' && run.billing)
        .reduce((sum, run) => sum + (run.billing.accountedUsd ?? 0), 0)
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
  function quote({ provider, model, prompt, ticket, limitUsd }) {
    if (provider !== 'deepseek') return { currency: 'USD', reservationUsd: 0, subscription: true };
    const rate = confirmedRate(model);
    // UTF-8 bytes plus formatting allowance deliberately over-estimate input tokens.
    const inputTokenAllowance = Buffer.byteLength(prompt + deepseekSystem, 'utf8') + 4096;
    const reservationUsd = money((inputTokenAllowance * rate.inputUsd + maxOutputTokens * rate.outputUsd) / 1e6);
    const spent = ticket ? usage(ticket.id).spentUsd : 0;
    const budget = amount(ticket?.budgetUsd ?? limitUsd ?? 0);
    const quoteKey = createHash('sha256').update(JSON.stringify({ prompt, model, rate, budget, spent })).digest('hex');
    return {
      quoteKey,
      currency: 'USD',
      model,
      reservationUsd,
      rate,
      inputTokenAllowance,
      maxOutputTokens,
      remainingUsd: money(Math.max(0, budget - spent)),
      affordable: spent + reservationUsd <= budget + 1e-9
    };
  }
  function prepare(run, prompt, input, ticket) {
    if (run.provider !== 'deepseek') return null;
    const bill = quote({ provider: run.provider, model: run.model, prompt, ticket, limitUsd: input.paidLimitUsd });
    if (input.approvePaid !== true)
      throw fail(
        'Approve this paid DeepSeek call before starting. Peyton never switches to a paid provider silently.',
        409
      );
    if (input.quoteKey !== bill.quoteKey)
      throw fail('The request, price, or budget changed. Review a new estimate.', 409);
    const approved = amount(input.approvedMaxUsd, 'Approved reservation');
    if (!bill.affordable)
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
      billing = {
        ...billing,
        accountedUsd: money(
          ((usage.inputTokens - cached) * billing.rate.inputUsd +
            cached * cachePrice +
            usage.outputTokens * billing.rate.outputUsd) /
            1e6
        ),
        uncertain: false,
        costEstimated: usage.cachedInputTokens === undefined || (cached > 0 && billing.rate.cacheInputUsd === undefined)
      };
    }
    return { ...run, ...(usage ? { usage } : {}), ...(billing ? { billing } : {}) };
  }
  return { rates, saveRates, usage, usageByTicket, quote, prepare, finish, reviewReservation };
}
