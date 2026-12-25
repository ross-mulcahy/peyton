// Learning ledger: is Peyton getting better with use? Derived on read from the records each ticket already
// keeps (owner reviews, Peyton's checks, the independent review, claim checks and token usage), so it never
// rewrites history and needs no migration. Report-only: nothing here changes prompts, routing or gates.
import { runUsage } from './ai-usage.mjs';
import { blockingFindings } from './code-review.mjs';
import { workerYielded } from './mission-budget.mjs';
import { verificationStamp } from './autonomy.mjs';
import { toolEfficiencyReport } from './tool-efficiency.mjs';

const DAY = 86400000;
const failedStatus = new Set(['failed', 'interrupted', 'cancelled']);
const tokensOf = run => {
  const usage = runUsage(run);
  return usage ? usage.inputTokens + usage.outputTokens : 0;
};
const time = value => {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
};
const ratio = (part, whole) => (whole ? part / whole : null);
const clip = (value, n = 300) => {
  const text = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > n ? text.slice(0, n - 1) + '…' : text;
};
// Monday 00:00 UTC of the week holding ms.
const weekStart = ms => {
  const date = new Date(ms);
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  return date.toISOString().slice(0, 10);
};
const percentile = (values, p) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
};
const role = run => (run.type === 'review' ? 'reviewer' : run.type === 'execute' ? 'worker' : 'planning');

// Runs whose tokens bought nothing the owner kept: failed runs, rejected claims, builds that Peyton's checks
// or the reviewer sent back (and those review rounds), and the work the owner reopened with "request changes".
function reworkRunIds(ticket, runs) {
  const ids = new Set();
  const byId = new Map(runs.map(run => [run.id, run]));
  for (const [index, run] of runs.entries()) {
    if (
      run.provider !== 'local' &&
      failedStatus.has(run.status) &&
      !(workerYielded(run) && run.sourceCheckpoint?.changed)
    )
      ids.add(run.id);
    if (run.type === 'execute' && run.claimCheck?.passed === false) ids.add(run.id);
    if (run.type === 'verification' && run.postBuild && run.status === 'failed') ids.add(run.postBuild.buildRunId);
    if (run.type === 'review' && run.review?.verdict === 'changes_requested') {
      ids.add(run.id);
      const build = runs.slice(0, index).findLast(r => r.type === 'execute' && r.phaseId === run.phaseId);
      if (build) ids.add(build.id);
    }
  }
  const order = new Map((ticket.phases ?? []).map((phase, index) => [phase.id, index]));
  for (const review of ticket.reviews ?? []) {
    if (review.decision !== 'request_changes') continue;
    const from = order.get(review.phaseId) ?? 0;
    for (const runId of review.runIds ?? []) {
      const run = byId.get(runId);
      if (run && (order.get(run.phaseId) ?? from) >= from) ids.add(runId);
    }
  }
  return ids;
}

// The owner sent back work that Peyton had verified (checks + claim check + independent review approved).
// Each one is a gap in what Peyton checks, and a candidate benchmark task.
function verifiedRejections(ticket, runs) {
  return (ticket.reviews ?? []).filter(review => {
    if (review.decision !== 'request_changes') return false;
    const ids = new Set(review.runIds ?? []);
    return Boolean(
      verificationStamp(
        {
          id: ticket.id,
          revision: review.revision,
          acceptance:
            runs.find(r => ids.has(r.id) && r.revision === review.revision && r.context?.ticket)?.context.ticket
              .acceptance ?? ticket.acceptance
        },
        runs.filter(run => ids.has(run.id))
      )
    );
  });
}

// A process can succeed while asking a question or reporting a blocker.
// Score only decisive attempts. Missing receipts and interrupted turns must
// neither reward nor penalize the model. A failed gate stays a failed first
// attempt even if another check or review subsequently passes.
export function buildAttempts(runs) {
  const active = new Map(),
    attempts = [];
  for (const run of runs) {
    if (run.deletedAt) continue;
    const key = JSON.stringify([run.ticketId, run.revision, run.phaseId]);
    if (run.type === 'execute') {
      active.delete(key);
      if (!run.allowEdits) continue;
      const attempt = { run, checks: null, review: null };
      active.set(key, attempt);
      attempts.push(attempt);
      continue;
    }
    const attempt = active.get(key);
    if (!attempt) continue;
    if (run.type === 'verification' && run.postBuild?.buildRunId === attempt.run.id) attempt.checks ??= run;
    if (run.type === 'review' && run.reviewOf?.buildRunIds?.includes(attempt.run.id) && attempt.checks)
      attempt.review ??= run;
  }
  return attempts.flatMap(({ run, checks, review }) => {
    if (
      run.claimCheck?.passed === false ||
      run.testIntegrity?.passed === false ||
      checks?.status === 'failed' ||
      checks?.report?.passed === false ||
      review?.review?.verdict === 'changes_requested'
    )
      return [{ run, passed: false, tokens: tokensOf(run) }];
    if (run.status !== 'succeeded' || run.result?.outcome !== 'completed' || !checks || !review) return [];
    const ticket = { id: run.ticketId, revision: run.revision, acceptance: run.context?.ticket?.acceptance };
    const stamp = verificationStamp(ticket, [run, checks, review]);
    return stamp?.buildRunId === run.id ? [{ run, passed: true, tokens: tokensOf(run) }] : [];
  });
}

// Run id -> whether that build attempt passed Peyton's gates first time, across all tickets.
export function firstPassByRun(runs) {
  const byTicket = new Map();
  for (const run of runs) {
    if (!run.ticketId || run.deletedAt) continue;
    if (!byTicket.has(run.ticketId)) byTicket.set(run.ticketId, []);
    byTicket.get(run.ticketId).push(run);
  }
  const result = new Map();
  for (const list of byTicket.values()) {
    list.sort((a, b) => (time(a.startedAt) ?? 0) - (time(b.startedAt) ?? 0));
    for (const attempt of buildAttempts(list)) result.set(attempt.run.id, attempt.passed);
  }
  return result;
}

/**
 * @param {{ runs: any[], tickets: any[], workspace?: string, projectId?: string, now?: number, weeks?: number }} options
 */
export function learningLedger({ runs, tickets, workspace, projectId, now = Date.now(), weeks = 8 }) {
  const selected = tickets.filter(
    t => !t.deletedAt && (!workspace || t.workspace === workspace) && (!projectId || t.projectId === projectId)
  );
  const ticketIds = new Set(selected.map(t => t.id));
  const runsByTicket = new Map();
  for (const run of runs) {
    if (run.deletedAt || !ticketIds.has(run.ticketId)) continue;
    if (!runsByTicket.has(run.ticketId)) runsByTicket.set(run.ticketId, []);
    runsByTicket.get(run.ticketId).push(run);
  }
  for (const list of runsByTicket.values()) list.sort((a, b) => (time(a.startedAt) ?? 0) - (time(b.startedAt) ?? 0));

  const outcomes = [];
  const attempts = [];
  const signals = [];
  for (const ticket of selected) {
    const ticketRuns = runsByTicket.get(ticket.id) ?? [];
    const rework = reworkRunIds(ticket, ticketRuns);
    const rejectedVerified = verifiedRejections(ticket, ticketRuns);
    attempts.push(...buildAttempts(ticketRuns).map(attempt => ({ ...attempt, ticket })));
    for (const review of ticket.reviews ?? [])
      if (review.decision === 'request_changes')
        signals.push({
          kind: rejectedVerified.includes(review) ? 'owner_rejected_verified' : 'owner_changes',
          ticketId: ticket.id,
          title: ticket.title,
          at: review.at,
          text: clip(review.feedback)
        });
    for (const run of ticketRuns) {
      if (run.type === 'review' && run.review?.verdict === 'changes_requested')
        for (const finding of blockingFindings(run.review))
          signals.push({
            kind: 'reviewer_blocker',
            ticketId: ticket.id,
            title: ticket.title,
            at: run.endedAt ?? run.startedAt,
            text: clip(`${finding.file ? finding.file + ': ' : ''}${finding.issue}`)
          });
      if (run.type === 'execute' && run.claimCheck?.passed === false)
        signals.push({
          kind: 'claim_check',
          ticketId: ticket.id,
          title: ticket.title,
          at: run.endedAt ?? run.startedAt,
          text: clip((run.claimCheck.failures ?? []).join(' '))
        });
      if (run.type === 'verification' && run.postBuild && run.status === 'failed')
        signals.push({
          kind: 'checks_failed',
          ticketId: ticket.id,
          title: ticket.title,
          at: run.endedAt ?? run.startedAt,
          text: clip(run.error || run.result?.summary)
        });
    }
    const accept = (ticket.reviews ?? []).findLast(r => r.decision === 'accept');
    if (ticket.status !== 'done' || !accept) continue;
    const acceptedAt = time(accept.at);
    if (acceptedAt === null) continue;
    const ai = ticketRuns.filter(run => run.provider !== 'local');
    const tokens = ai.reduce((n, run) => n + tokensOf(run), 0);
    outcomes.push({
      ticketId: ticket.id,
      title: ticket.title,
      projectId: ticket.projectId,
      acceptedAt: accept.at,
      week: weekStart(acceptedAt),
      firstTime: !(ticket.reviews ?? []).some(r => r.decision === 'request_changes'),
      ownerChangeRequests: (ticket.reviews ?? []).filter(r => r.decision === 'request_changes').length,
      verifiedRejections: rejectedVerified.length,
      fixLoop: ticketRuns.some(
        r =>
          (r.type === 'verification' && r.postBuild && r.status === 'failed') ||
          (r.type === 'review' && r.review?.verdict === 'changes_requested') ||
          (r.type === 'execute' && r.claimCheck?.passed === false)
      ),
      aiCalls: ai.length,
      tokens,
      reworkTokens: ai.filter(run => rework.has(run.id)).reduce((n, run) => n + tokensOf(run), 0),
      apiUsd: ai.reduce((n, run) => n + (run.billing?.accountedUsd || 0), 0)
    });
  }

  // Weekly trend over the last `weeks` weeks that have any accepted ticket or AI call.
  const since = now - weeks * 7 * DAY;
  const buckets = new Map();
  const bucket = week => {
    if (!buckets.has(week))
      buckets.set(week, {
        week,
        accepted: 0,
        firstTime: 0,
        fixLoop: 0,
        verifiedRejections: 0,
        tokens: 0,
        reworkTokens: 0,
        apiUsd: 0,
        cache: { worker: { input: 0, cached: 0 }, reviewer: { input: 0, cached: 0 } }
      });
    return buckets.get(week);
  };
  for (const outcome of outcomes) {
    if (time(outcome.acceptedAt) < since) continue;
    const b = bucket(outcome.week);
    b.accepted++;
    b.firstTime += outcome.firstTime ? 1 : 0;
    b.fixLoop += outcome.fixLoop ? 1 : 0;
    b.verifiedRejections += outcome.verifiedRejections;
    b.tokens += outcome.tokens;
    b.reworkTokens += outcome.reworkTokens;
    b.apiUsd += outcome.apiUsd;
  }
  const cacheTotals = { worker: { input: 0, cached: 0 }, reviewer: { input: 0, cached: 0 } };
  const promptBytes = new Map();
  for (const list of runsByTicket.values())
    for (const run of list) {
      const started = time(run.startedAt);
      const kind = role(run);
      const usage = runUsage(run);
      if (kind !== 'planning' && usage?.cachedInputTokens !== undefined && started !== null && started >= since) {
        for (const target of [cacheTotals[kind], bucket(weekStart(started)).cache[kind]]) {
          target.input += usage.inputTokens;
          target.cached += usage.cachedInputTokens;
        }
      }
      if (run.type === 'execute' && Number.isSafeInteger(run.efficiency?.promptBytes)) {
        const phase = String(run.phaseName ?? '').toLowerCase() || 'unnamed';
        const entry = promptBytes.get(phase) ?? { phase, runs: 0, bytes: 0 };
        entry.runs++;
        entry.bytes += run.efficiency.promptBytes;
        promptBytes.set(phase, entry);
      }
    }
  const trend = [...buckets.values()]
    .sort((a, b) => a.week.localeCompare(b.week))
    .map(b => ({
      week: b.week,
      accepted: b.accepted,
      firstTimeRate: ratio(b.firstTime, b.accepted),
      fixLoopRate: ratio(b.fixLoop, b.accepted),
      verifiedRejections: b.verifiedRejections,
      tokensPerAccepted: b.accepted ? Math.round(b.tokens / b.accepted) : null,
      reworkShare: ratio(b.reworkTokens, b.tokens),
      apiUsd: b.apiUsd,
      workerCacheRate: ratio(b.cache.worker.cached, b.cache.worker.input),
      reviewerCacheRate: ratio(b.cache.reviewer.cached, b.cache.reviewer.input)
    }));

  // Build attempts by phase label, provider, model and effort: first-time pass rate first, then tokens.
  const models = new Map();
  for (const { run, passed, tokens, ticket } of attempts) {
    const key = JSON.stringify([
      String(run.phaseName ?? '').toLowerCase(),
      run.provider,
      run.model || 'default',
      run.effort || 'n/a'
    ]);
    const entry = models.get(key) ?? {
      phase: String(run.phaseName ?? '').toLowerCase(),
      provider: run.provider,
      model: run.model || 'default',
      effort: run.effort || 'n/a',
      attempts: 0,
      passed: 0,
      tokens: 0,
      tickets: new Set(),
      accepted: new Set()
    };
    entry.attempts++;
    entry.passed += passed ? 1 : 0;
    entry.tokens += tokens;
    entry.tickets.add(ticket.id);
    if (ticket.status === 'done') entry.accepted.add(ticket.id);
    models.set(key, entry);
  }
  const modelOutcomes = [...models.values()]
    .map(({ tickets: seen, accepted, ...entry }) => ({
      ...entry,
      firstPassRate: ratio(entry.passed, entry.attempts),
      tokensPerAttempt: entry.attempts ? Math.round(entry.tokens / entry.attempts) : null,
      tickets: seen.size,
      acceptedTickets: accepted.size
    }))
    .sort((a, b) => a.phase.localeCompare(b.phase) || b.firstPassRate - a.firstPassRate || a.tokens - b.tokens);

  const accepted = outcomes.length;
  const tokens = outcomes.map(o => o.tokens).filter(n => n > 0);
  const sum = key => outcomes.reduce((n, o) => n + o[key], 0);
  return {
    generatedAt: new Date(now).toISOString(),
    toolEfficiency: toolEfficiencyReport([...runsByTicket.values()].flat()),
    totals: {
      acceptedTickets: accepted,
      firstTimeRate: ratio(outcomes.filter(o => o.firstTime).length, accepted),
      fixLoopRate: ratio(outcomes.filter(o => o.fixLoop).length, accepted),
      verifiedRejections: sum('verifiedRejections'),
      tokensPerAccepted: accepted ? Math.round(sum('tokens') / accepted) : null,
      reworkShare: ratio(sum('reworkTokens'), sum('tokens')),
      apiUsdPerAccepted: accepted ? sum('apiUsd') / accepted : null,
      workerCacheRate: ratio(cacheTotals.worker.cached, cacheTotals.worker.input),
      reviewerCacheRate: ratio(cacheTotals.reviewer.cached, cacheTotals.reviewer.input),
      buildFirstPassRate: ratio(attempts.filter(a => a.passed).length, attempts.length)
    },
    // What similar accepted tickets actually used: a basis for budgets and autopilot caps.
    tokenEstimate: { samples: tokens.length, median: percentile(tokens, 50), p90: percentile(tokens, 90) },
    trend,
    modelOutcomes,
    promptBytesByPhase: [...promptBytes.values()]
      .map(entry => ({ phase: entry.phase, runs: entry.runs, meanBytes: Math.round(entry.bytes / entry.runs) }))
      .sort((a, b) => b.meanBytes - a.meanBytes),
    signals: signals
      .filter(signal => signal.text)
      .sort((a, b) => String(b.at).localeCompare(String(a.at)))
      .slice(0, 20),
    limitations: [
      'Rework counts the tokens of failed runs, rejected claims, builds sent back by checks or review, and work you reopened. It is an estimate: some of that work informed the fix.',
      'Cache rates cover only calls whose provider reported cached tokens.',
      'First-pass rates use linked build, check and review evidence or an explicit failure. Unresolved attempts are excluded. History can inform recommendations. It never changes assignments.'
    ]
  };
}
