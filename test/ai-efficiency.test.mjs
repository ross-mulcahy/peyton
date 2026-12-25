import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizedUsage, usageReport } from '../lib/ai-usage.mjs';
import { compactContext, repeatedBlocker, workflowState } from '../lib/ai-efficiency.mjs';
import { phaseRecommendation } from '../lib/recommendations.mjs';
import { createBilling } from '../lib/billing.mjs';
import { verificationPhase } from '../lib/verification.mjs';
import { usageMarkup } from '../public/usage.js';
test('provider cache and reasoning counters normalize without inventing unknown cache usage', () => {
  assert.deepEqual(normalizedUsage({ input_tokens: 100, output_tokens: 20, cached_input_tokens: 80 }), {
    inputTokens: 100,
    outputTokens: 20,
    cachedInputTokens: 80,
    uncachedInputTokens: 20
  });
  assert.equal(
    normalizedUsage({ prompt_tokens: 100, completion_tokens: 10, prompt_cache_miss_tokens: 25 }).cachedInputTokens,
    75
  );
  assert.equal(
    normalizedUsage({
      input_tokens: 10,
      output_tokens: 1,
      input_tokens_details: { cached_tokens: 9 },
      output_tokens_details: { reasoning_tokens: 1 }
    }).reasoningTokens,
    1
  );
  assert.equal(normalizedUsage({ input_tokens: 10, output_tokens: 1 }).cachedInputTokens, undefined);
  assert.equal(
    normalizedUsage({ input_tokens: 10, output_tokens: 1, cached_input_tokens: 20 }).cachedInputTokens,
    undefined
  );
  assert.equal(normalizedUsage({ input_tokens: -1, output_tokens: 1 }), null);
});
test('usage reports preserve Space boundaries, distinguish local checks and recover old cache events without mutation', () => {
  const runs = [
    {
      id: 'a',
      provider: 'codex',
      type: 'execute',
      projectId: 'p',
      ticketId: 't',
      status: 'succeeded',
      usage: { inputTokens: 100, outputTokens: 10 },
      events: [{ type: 'usage', usage: { input_tokens: 100, output_tokens: 10, cached_input_tokens: 90 } }]
    },
    {
      provider: 'codex',
      type: 'scope',
      context: { project: { workspace: 'personal' } },
      projectId: 'p',
      usage: { inputTokens: 10, outputTokens: 2 }
    },
    { provider: 'local', type: 'verification', ticketId: 't' },
    {
      provider: 'deepseek',
      type: 'decision',
      workspace: 'work',
      usage: { inputTokens: 1000, outputTokens: 10 },
      billing: { accountedUsd: 2, uncertain: true }
    }
  ];
  const before = structuredClone(runs),
    tickets = [{ id: 't', workspace: 'personal', status: 'done' }];
  const report = usageReport({ runs, tickets, workspace: 'personal' });
  assert.equal(report.total.aiCalls, 2);
  assert.equal(report.total.localChecks, 1);
  assert.equal(report.total.cachedInputTokens, 90);
  assert.equal(report.total.apiUsd, 0);
  assert.equal(report.total.inputTokens, 110);
  assert.equal(report.acceptedTimedTickets, 0);
  assert.equal(report.meanAcceptedDeliveryMs, null);
  assert.deepEqual(runs, before);
  const html = usageMarkup(report, [{ id: 'p', name: '<script>unsafe</script>' }], s =>
    String(s).replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  );
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /<caption>/);
  assert.match(html, /scope="col"/);
  assert.doesNotMatch(html, /<script>/);
});
test('context bounds ancillary evidence while preserving scope, fresh answers, current access and recent decisions verbatim', () => {
  const context = {
    project: {
      name: 'App',
      permissions: [{ resource: 'exact grant', limits: 'Do not send.' }],
      context: { constraints: 'No data deletion.' }
    },
    ticket: {
      id: 't',
      revision: 2,
      requirements: 'R'.repeat(20000),
      acceptance: 'A'.repeat(20000),
      questions: [{ id: 'q', question: 'What is needed?', answer: 'answer '.repeat(1200) }],
      notes: [{ id: 'n', text: 'Latest decision '.repeat(500) }],
      phases: [],
      baseline: { requirements: 'obsolete' }
    },
    previousRuns: Array.from({ length: 10 }, (_, i) => ({
      id: String(i),
      revision: i ? 2 : 1,
      result: { summary: 'evidence '.repeat(2000), deliverables: ['output '.repeat(1000)] }
    })),
    sharedProjectKnowledge: { items: [], omitted: 0 }
  };
  const before = structuredClone(context),
    result = compactContext(context, 'decision');
  assert.deepEqual(context, before);
  assert.equal(result.ticket.requirements, context.ticket.requirements);
  assert.equal(result.ticket.acceptance, context.ticket.acceptance);
  assert.equal(result.ticket.questions[0].answer, context.ticket.questions[0].answer);
  assert.equal(result.ticket.notes[0].text, context.ticket.notes[0].text);
  assert.deepEqual(result.project.permissions, context.project.permissions);
  assert.ok(result.previousRuns.length <= 2);
  assert.equal(result.ticket.baseline, undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= result.contextPolicy.contextBudgetBytes + 1000);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) < Buffer.byteLength(JSON.stringify(context)) / 2);
});
test('repeat guard catches an unchanged blocker but accepts genuinely changed build evidence', () => {
  const base = {
    ticketId: 't',
    phaseId: 'p',
    revision: 1,
    type: 'execute',
    result: { outcome: 'needs_input', questions: ['Did the app open?'] },
    efficiency: { evidence: 'build-a' }
  };
  assert.ok(repeatedBlocker({ ...base, id: 'second' }, [{ ...base, id: 'first' }]));
  assert.equal(
    repeatedBlocker({ ...base, id: 'second', efficiency: { evidence: 'build-b' } }, [{ ...base, id: 'first' }]),
    null
  );
  const ticket = { revision: 1, phases: [], questions: [], notes: [] };
  assert.notEqual(workflowState(ticket, { id: 'p' }, 'a'), workflowState(ticket, { id: 'p' }, 'b'));
});
test('simple phases avoid project-wide risk inflation; proven accepted history can advise a model without overriding assignments', () => {
  const base = {
    ticket: {
      id: 't',
      title: 'Summarise settings',
      requirements: 'Format a summary',
      acceptance: 'Clear',
      revision: 1,
      questions: []
    },
    project: { context: { constraints: 'OAuth application' } },
    phase: { id: 'p', name: 'Summarise', assignment: {} },
    providers: ['codex'],
    connections: { codex: { available: true } },
    models: [
      { model: 'default', isDefault: true, efforts: ['low', 'medium', 'high'] },
      { model: 'efficient', efforts: ['low', 'medium'] }
    ]
  };
  const runs = Array.from({ length: 3 }, () => ({
    accepted: true,
    provider: 'codex',
    type: 'execute',
    phaseName: 'Summarise',
    model: 'efficient',
    result: { outcome: 'completed' },
    usage: { inputTokens: 100, outputTokens: 10 }
  }));
  assert.equal(phaseRecommendation({ ...base, runs }).selection.model, 'efficient');
  assert.equal(phaseRecommendation({ ...base, runs }).selection.effort, 'low');
  assert.equal(
    phaseRecommendation({
      ...base,
      phase: { ...base.phase, assignment: { provider: 'codex', model: 'default' } },
      runs
    }).selection.model,
    'default'
  );
  assert.equal(phaseRecommendation({ ...base, runs: runs.slice(0, 2) }).selection.model, 'default');
  for (const name of ['Verify', 'Automated verification', 'Local tests'])
    assert.equal(
      verificationPhase({ testProfile: { enabled: true, autoVerify: true } }, { name, assignment: {} }),
      true
    );
});
test('cached input discounts affect recorded estimates only after usage, never the paid reservation', () => {
  const rows = [];
  const store = {
    all: () => rows,
    get: (_t, id) => {
      const row = rows.find(r => r.id === id);
      if (!row) throw Error('Record not found.');
      return row;
    },
    put: (_t, row) => {
      rows.splice(0, rows.length, row);
      return row;
    }
  };
  const billing = createBilling(store);
  billing.saveRates({ rates: [{ model: 'test', inputUsd: 1, outputUsd: 2, cacheInputUsd: 0.1 }] });
  const quote = billing.quote({ provider: 'deepseek', model: 'test', prompt: 'hello', limitUsd: 1 });
  assert.equal(quote.rate.inputUsd, 1);
  const run = {
    billing: {
      rate: quote.rate,
      reservationUsd: quote.reservationUsd,
      accountedUsd: quote.reservationUsd,
      uncertain: true
    },
    events: [{ type: 'usage', usage: { prompt_tokens: 1000, completion_tokens: 100, prompt_cache_hit_tokens: 900 } }]
  };
  const finished = billing.finish(run);
  assert.equal(finished.billing.accountedUsd, 0.00039);
  assert.equal(finished.billing.uncertain, false);
  assert.equal(finished.billing.costEstimated, false);
  assert.ok(quote.reservationUsd > finished.billing.accountedUsd);
});
test('unchanged repeated failures require diagnosis rather than another identical expensive attempt', () => {
  const run = {
    id: 'new',
    type: 'execute',
    ticketId: 't',
    phaseId: 'p',
    revision: 1,
    status: 'failed',
    error: 'Tool unavailable',
    efficiency: { stateFingerprint: 'same' }
  };
  assert.match(repeatedBlocker(run, [{ ...run, id: 'previous' }]).reason, /same failure repeated/);
  assert.equal(repeatedBlocker(run, [{ ...run, id: 'previous', efficiency: { stateFingerprint: 'changed' } }]), null);
});
test('routing evidence must belong to the accepted current revision and Space, and its latest completed phase', async () => {
  const { acceptedRunEvidence } = await import('../lib/recommendations.mjs');
  const run = {
    id: 'r',
    ticketId: 't',
    phaseId: 'p',
    revision: 2,
    type: 'execute',
    status: 'succeeded',
    result: { outcome: 'completed', summary: 'Verified current output' }
  };
  const ticket = {
    id: 't',
    workspace: 'personal',
    status: 'done',
    revision: 2,
    phases: [{ id: 'p', status: 'completed', evidence: run.result.summary }]
  };
  assert.equal(acceptedRunEvidence(run, [ticket], [run], 'personal'), true);
  assert.equal(acceptedRunEvidence({ ...run, revision: 1 }, [ticket], [run], 'personal'), false);
  assert.equal(acceptedRunEvidence(run, [ticket], [run], 'work'), false);
  assert.equal(acceptedRunEvidence(run, [ticket], [run, { ...run, id: 'later', status: 'failed' }], 'personal'), false);
});
test('routing prefers the model that passes Peyton’s gates first time, then the lower token use', () => {
  const base = {
    ticket: {
      id: 't',
      title: 'Add a flag',
      requirements: 'Add --json',
      acceptance: 'Works',
      revision: 1,
      questions: []
    },
    project: {},
    phase: { id: 'p', name: 'Build', assignment: {} },
    providers: ['codex'],
    connections: { codex: { available: true } },
    models: [
      { model: 'cheap', isDefault: true, efforts: ['low', 'medium', 'high'] },
      { model: 'careful', efforts: ['low', 'medium', 'high'] }
    ]
  };
  const accepted = (model, tokens) =>
    Array.from({ length: 3 }, () => ({
      accepted: true,
      provider: 'codex',
      type: 'execute',
      phaseName: 'Build',
      model,
      result: { outcome: 'completed' },
      usage: { inputTokens: tokens, outputTokens: 10 }
    }));
  const attempts = (model, passes, total) =>
    Array.from({ length: total }, (_, index) => ({
      provider: 'codex',
      type: 'execute',
      phaseName: 'Build',
      model,
      firstPass: index < passes
    }));
  const tokensOnly = [...accepted('cheap', 100), ...accepted('careful', 500)];
  assert.equal(phaseRecommendation({ ...base, runs: tokensOnly }).selection.model, 'cheap');
  const result = phaseRecommendation({
    ...base,
    runs: [...tokensOnly, ...attempts('cheap', 1, 4), ...attempts('careful', 4, 4)]
  });
  assert.equal(result.selection.model, 'careful');
  assert.match(result.reasons.join(' '), /100% of 4 build attempts/);
  const tie = phaseRecommendation({
    ...base,
    runs: [...tokensOnly, ...attempts('cheap', 4, 4), ...attempts('careful', 4, 4)]
  });
  assert.equal(tie.selection.model, 'cheap');
});

test('accepted evidence survives a host annotation only when linked to the accepted build', async () => {
  const { acceptedRunEvidence } = await import('../lib/recommendations.mjs');
  const run = {
    id: 'b',
    ticketId: 't',
    revision: 2,
    phaseId: 'build',
    type: 'execute',
    status: 'succeeded',
    result: { outcome: 'completed', summary: 'Implemented' }
  };
  const phase = { id: 'build', status: 'completed', evidence: 'Implemented\nChecks and review passed.' };
  const ticket = {
    id: 't',
    workspace: 'personal',
    revision: 2,
    status: 'done',
    reviews: [{ decision: 'accept', revision: 2, runIds: ['b', 'c', 'r'] }],
    phases: [phase]
  };
  const eligible = (patch = {}) => acceptedRunEvidence(run, [{ ...ticket, ...patch }], [run], 'personal');
  assert.equal(eligible(), true);
  assert.equal(eligible({ reviews: [] }), false);
  assert.equal(eligible({ status: 'ready' }), false);
  assert.equal(eligible({ revision: 3 }), false);
  assert.equal(eligible({ phases: [{ ...phase, evidenceRunId: 'wrong' }] }), false);
  assert.equal(eligible({ phases: [{ ...phase, evidenceRunId: 'b', evidence: 'Host note' }] }), true);
});
