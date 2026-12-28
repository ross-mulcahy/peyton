import { capabilities } from './providers.mjs';

const count = v => (Number.isSafeInteger(v) && v >= 0 ? v : null);
export function normalizedUsage(raw) {
  const input = count(raw?.input_tokens ?? raw?.prompt_tokens),
    output = count(raw?.output_tokens ?? raw?.completion_tokens);
  if (input === null || output === null) return null;
  const hit = count(
    raw?.cached_input_tokens ??
      raw?.prompt_cache_hit_tokens ??
      raw?.input_tokens_details?.cached_tokens ??
      raw?.prompt_tokens_details?.cached_tokens
  );
  const miss = count(raw?.prompt_cache_miss_tokens);
  const cached = hit !== null && hit <= input ? hit : miss !== null && miss <= input ? input - miss : null;
  const reasoning = count(
    raw?.output_tokens_details?.reasoning_tokens ?? raw?.completion_tokens_details?.reasoning_tokens
  );
  return {
    inputTokens: input,
    outputTokens: output,
    ...(cached !== null ? { cachedInputTokens: cached, uncachedInputTokens: input - cached } : {}),
    ...(reasoning !== null ? { reasoningTokens: reasoning } : {})
  };
}
// A run's token usage: what Peyton recorded, filled in from the provider's last usage event.
export function runUsage(run) {
  const raw = normalizedUsage((run.events ?? []).findLast(e => e.type === 'usage')?.usage);
  return run.usage ? { ...raw, ...run.usage } : raw;
}
/** @param {{ runs: any[], tickets: any[], workspace?: string, projectId?: string }} options */
export function usageReport({ runs, tickets, workspace, projectId }) {
  const spaces = workspace ? new Map(tickets.map(t => [t.id, t.workspace])) : null;
  const selected = runs.filter(
    r =>
      (!workspace ||
        r.workspace === workspace ||
        r.context?.project?.workspace === workspace ||
        spaces.get(r.ticketId) === workspace) &&
      (!projectId || r.projectId === projectId)
  );
  const blank = () => ({
    runs: 0,
    aiCalls: 0,
    localChecks: 0,
    reportedRuns: 0,
    cacheReportedRuns: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    uncachedInputTokens: 0,
    needsInput: 0,
    succeeded: 0,
    failed: 0,
    retries: 0,
    loopStops: 0,
    durationMs: 0,
    apiUsd: 0,
    estimatedApiRuns: 0,
    subscriptionCalls: 0,
    promptBytes: 0,
    promptReportedRuns: 0
  });
  const total = blank(),
    groups = new Map();
  for (const r of selected) {
    const key = JSON.stringify([r.projectId, r.type, r.phaseName, r.provider, r.model || 'default', r.effort || 'n/a']);
    if (!groups.has(key))
      groups.set(key, {
        projectId: r.projectId,
        type: r.type,
        phase: r.phaseName,
        provider: r.provider,
        model: r.model || 'default',
        effort: r.effort || 'n/a',
        ...blank()
      });
    const usage = runUsage(r);
    for (const g of [total, groups.get(key)]) {
      if (Number.isSafeInteger(r.efficiency?.promptBytes)) {
        g.promptBytes += r.efficiency.promptBytes + (r.parallel?.promptBytes ?? 0);
        g.promptReportedRuns++;
      }
      g.runs++;
      const calls = r.billing?.toolLoop
        ? (r.events ?? []).reduce((count, event) => {
            const index = event.type === 'request' ? event.requestIndex : event.type === 'usage' ? event.requests : 0;
            return Number.isSafeInteger(index) && index <= r.billing.maxRequests ? Math.max(count, index) : count;
          }, 0)
        : 1 + Number(!!r.parallel) + Number(!!r.outputRetry);
      g.aiCalls += r.provider !== 'local' ? calls : 0;
      g.localChecks += r.provider === 'local' ? 1 : 0;
      g.subscriptionCalls += capabilities(r.provider).billing === 'subscription' ? calls : 0;
      if (usage) {
        g.reportedRuns++;
        g.inputTokens += usage.inputTokens;
        g.outputTokens += usage.outputTokens;
        if (usage.cachedInputTokens !== undefined) {
          g.cacheReportedRuns++;
          g.cachedInputTokens += usage.cachedInputTokens;
          g.uncachedInputTokens += usage.uncachedInputTokens ?? usage.inputTokens - usage.cachedInputTokens;
        }
      }
      g.succeeded += r.status === 'succeeded' ? 1 : 0;
      g.needsInput += r.result?.outcome === 'needs_input' ? 1 : 0;
      g.failed += ['failed', 'interrupted', 'cancelled'].includes(r.status) ? 1 : 0;
      g.retries += r.retryOf ? 1 : 0;
      g.loopStops += r.loopDetected ? 1 : 0;
      const duration = Date.parse(r.endedAt) - Date.parse(r.startedAt);
      if (Number.isFinite(duration) && duration >= 0) g.durationMs += duration;
      g.apiUsd += r.billing?.accountedUsd || 0;
      g.estimatedApiRuns += r.billing && (r.billing.uncertain || r.billing.costEstimated) ? 1 : 0;
    }
  }
  const accepted = tickets.filter(
    t => t.status === 'done' && (!workspace || t.workspace === workspace) && (!projectId || t.projectId === projectId)
  );
  const timed = accepted
    .map(t => Date.parse(t.reviews?.findLast(r => r.decision === 'accept')?.at) - Date.parse(t.createdAt))
    .filter(n => Number.isFinite(n) && n >= 0);
  return {
    localPermissionReviews: tickets
      .filter(t => (!workspace || t.workspace === workspace) && (!projectId || t.projectId === projectId))
      .reduce((n, t) => n + (t.decisionReviews ?? []).filter(r => r.localAssessment).length, 0),
    acceptedTimedTickets: timed.length,
    meanAcceptedDeliveryMs: timed.length ? timed.reduce((n, x) => n + x, 0) / timed.length : null,
    total,
    groups: [...groups.values()],
    acceptedTickets: accepted.length,
    acceptedDeliveryMs: accepted.reduce((sum, t) => {
      const end = t.reviews?.findLast(r => r.decision === 'accept')?.at;
      const elapsed = Date.parse(end) - Date.parse(t.createdAt);
      return sum + (Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : 0);
    }, 0),
    limitations: [
      'Provider input totals can include repeated and cached context; they are not unique text or subscription quota measurements.',
      'API amounts are local estimates or reservations, not provider invoices. Cache usage is unknown when not reported.',
      'Run completion is separate from owner acceptance. Historical records are not rewritten.'
    ]
  };
}
// Token usage of two provider calls in one run (a corrected-output retry), summed field by field.
export function addUsage(first, second) {
  if (!first) return second;
  if (!second) return first;
  /** @type {Record<string, number>} */
  const total = { ...second };
  for (const [key, value] of Object.entries(first))
    if (typeof value === 'number') total[key] = (typeof total[key] === 'number' ? total[key] : 0) + value;
  return total;
}
