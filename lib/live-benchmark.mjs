import { createHash, randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { benchmarkCases, benchmarkSuiteVersion, gradeBenchmark } from './benchmark-cases.mjs';
import { buildPrompt, runCodex } from './workers.mjs';
import { selectedSkills } from './worker-skills.mjs';
import { deepseekSystem } from './billing.mjs';
import { fail } from './store.mjs';
const round = n => Math.ceil(n * 1e6) / 1e6;
const hash = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const maxOutputTokens = 2048;
export const benchmarkLimits = { maxBudgetUsd: 1, maxCalls: 24, timeoutMs: 120000, maxOutputTokens };
const instructions =
  '\nBENCHMARK: Synthetic text-only decision assessment. Return JSON only. Do not use any tools, read files, contact services, execute work, or claim tests were performed. No benchmark output is applied to tickets.\n';
export function benchmarkPrompt(test) {
  return (
    buildPrompt({
      ...test.input,
      ticket: {
        ...test.input.ticket,
        requirements: test.input.ticket.requirements + '\nReview request: ' + test.input.brief
      }
    }) + instructions
  );
}
export function summarizeBenchmark(report) {
  return report.candidates.map((candidate, index) => {
    const rows = report.results.filter(r => r.candidateIndex === index),
      attempts = rows.length,
      passed = rows.filter(r => r.pass).length;
    return {
      ...candidate,
      attempts,
      passed,
      expected: report.repeats * benchmarkCases.length,
      passRate: attempts ? passed / attempts : null,
      usageReportedCalls: rows.filter(r => r.usage).length,
      inputTokens: rows.reduce((s, r) => s + (r.usage?.inputTokens ?? 0), 0),
      outputTokens: rows.reduce((s, r) => s + (r.usage?.outputTokens ?? 0), 0),
      accountedUsd: round(rows.reduce((s, r) => s + r.accountedUsd, 0)),
      uncertainCalls: rows.filter(r => r.uncertain).length,
      meanLatencyMs: attempts ? Math.round(rows.reduce((s, r) => s + r.latencyMs, 0) / attempts) : null
    };
  });
}
export async function deepseekBenchmarkCall({ candidate, prompt, rate, signal, credentials, fetchImpl = fetch }) {
  const response = await fetchImpl('https://api.deepseek.com/chat/completions', {
    method: 'POST',
    signal,
    headers: { Authorization: `Bearer ${credentials.apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: candidate.model,
      messages: [
        { role: 'system', content: deepseekSystem },
        { role: 'user', content: prompt }
      ],
      response_format: { type: 'json_object' },
      max_tokens: maxOutputTokens,
      thinking: { type: candidate.effort === 'none' ? 'disabled' : 'enabled' },
      ...(candidate.effort === 'none' ? {} : { reasoning_effort: candidate.effort })
    })
  });
  if (!response.ok) throw Error('Provider request failed. No automatic retry was made.');
  // Bounded response; never persist reasoning traces, headers or raw provider errors.
  const reader = response.body.getReader(),
    chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 256000) {
        await reader.cancel();
        throw Error('Provider response exceeded the benchmark limit.');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const data = JSON.parse(Buffer.concat(chunks).toString('utf8')),
    usage = data.usage;
  const inputTokens = usage?.prompt_tokens,
    outputTokens = usage?.completion_tokens;
  const valid =
    Number.isSafeInteger(inputTokens) && inputTokens >= 0 && Number.isSafeInteger(outputTokens) && outputTokens >= 0;
  return {
    output: data.choices?.[0]?.message?.content ?? '',
    truncated: data.choices?.[0]?.finish_reason !== 'stop',
    usage: valid ? { inputTokens, outputTokens } : null,
    actualUsd: valid ? round((inputTokens * rate.inputUsd + outputTokens * rate.outputUsd) / 1e6) : null
  };
}
export function createLiveBenchmark({
  store,
  dataDir,
  buildInfo,
  active,
  isBusy,
  allowedProviders,
  rates,
  models,
  credentials,
  codexAvailable,
  callDeepseek = deepseekBenchmarkCall,
  callCodex = runCodex,
  onFinished = /** @param {any} _report */ _report => {}
}) {
  let pending = null;
  const reports = () => store.all('local_settings').filter(r => r.kind === 'live-benchmark');
  for (const row of reports().filter(r => r.status === 'running')) {
    row.status = 'interrupted';
    row.finishedAt = new Date().toISOString();
    store.put('local_settings', row);
  }
  const list = workspace =>
    reports()
      .filter(r => r.workspace === workspace)
      .slice(-10)
      .toReversed()
      .map(r => ({ ...r, summary: summarizeBenchmark(r) }));
  async function quote(input) {
    if (!['work', 'personal'].includes(input.workspace)) throw fail('Select Work or Personal.');
    if (!Number.isFinite(input.budgetUsd) || input.budgetUsd < 0 || input.budgetUsd > 1)
      throw fail('Benchmark API budget must be between $0 and $1.');
    if (![1, 2, 3].includes(input.repeats)) throw fail('Use 1–3 repetitions.');
    if (!Array.isArray(input.candidates) || input.candidates.length !== 2)
      throw fail('Select two distinct model/effort combinations.');
    const candidates = [],
      providers = allowedProviders(input.workspace),
      catalog = input.candidates.some(c => c?.provider === 'codex') ? await models() : [];
    for (const c of input.candidates) {
      if (!c || !['codex', 'deepseek'].includes(c.provider) || !providers.includes(c.provider))
        throw fail('A selected provider is not allowed in this Space.', 403);
      if (typeof c.model !== 'string' || !c.model || c.model.length > 100) throw fail('Select an exact model ID.');
      if (c.provider === 'codex') {
        const model = catalog.find(m => m.model === c.model);
        if (!model?.efforts.includes(c.effort) || !(await codexAvailable()))
          throw fail('Select an available Codex model and supported effort.');
        candidates.push({ provider: c.provider, model: c.model, effort: c.effort });
      } else {
        const config = await credentials();
        if (!config.enabled || !config.apiKey) throw fail('Enable your saved DeepSeek connection first.');
        if (!['none', 'low', 'high'].includes(c.effort))
          throw fail('DeepSeek benchmark effort must be none, low or high.');
        const rate = rates().find(r => r.model === c.model),
          when = Date.parse(rate?.confirmedAt);
        if (
          !rate ||
          !Number.isFinite(when) ||
          when > Date.now() + 60000 ||
          Date.now() - when > 30 * 86400000 ||
          !Number.isFinite(rate.inputUsd) ||
          rate.inputUsd <= 0 ||
          !Number.isFinite(rate.outputUsd) ||
          rate.outputUsd <= 0
        )
          throw fail('Confirm current prices for this exact DeepSeek model in Spending controls.', 409);
        candidates.push({ provider: c.provider, model: c.model, effort: c.effort, rate });
      }
    }
    if (new Set(candidates.map(c => `${c.provider}:${c.model}:${c.effort}`)).size !== 2)
      throw fail('Choose two different combinations.');
    const cases = benchmarkCases.map(test => {
      const prompt = benchmarkPrompt(test);
      return {
        id: test.id,
        promptSha256: hash(prompt),
        inputAllowance: Buffer.byteLength(prompt + deepseekSystem) + 4096,
        skills: selectedSkills(test.input).map(({ id, sha256 }) => ({ id, sha256 }))
      };
    });
    const reservationUsd = round(
      candidates.reduce(
        (s, c) =>
          s +
          (c.rate
            ? cases.reduce(
                (sum, t) =>
                  sum + round((t.inputAllowance * c.rate.inputUsd + maxOutputTokens * c.rate.outputUsd) / 1e6),
                0
              )
            : 0),
        0
      ) * input.repeats
    );
    const plan = {
      workspace: input.workspace,
      budgetUsd: input.budgetUsd,
      repeats: input.repeats,
      candidates,
      cases,
      suite: benchmarkSuiteVersion,
      sourceSha256: buildInfo.sourceSha256,
      calls: cases.length * candidates.length * input.repeats,
      subscriptionCalls: candidates.filter(c => c.provider === 'codex').length * cases.length * input.repeats,
      reservationUsd,
      maxOutputTokens,
      timeoutMs: benchmarkLimits.timeoutMs
    };
    if (plan.calls > 24 || reservationUsd > input.budgetUsd)
      throw fail(
        `This plan reserves $${reservationUsd.toFixed(6)}. Reduce repetitions, change candidates, or increase the cap (maximum $1).`,
        409
      );
    return { ...plan, quoteKey: hash(plan) };
  }
  async function start(input) {
    if (isBusy() || pending) throw fail('Finish active work before starting a benchmark.', 409);
    const plan = await quote(input);
    if (isBusy() || pending) throw fail('Work started while preparing the benchmark. Try again when idle.', 409);
    if (input.approve !== true || input.quoteKey !== plan.quoteKey)
      throw fail('Review and explicitly approve the current benchmark plan.', 409);
    const controller = new AbortController(),
      id = randomUUID(),
      key = `benchmark:${id}`;
    const report = {
      id: key,
      kind: 'live-benchmark',
      ...plan,
      buildInfo,
      createdAt: new Date().toISOString(),
      status: 'running',
      results: [],
      accountedUsd: 0,
      limitations:
        'Small synthetic text-only suite with deterministic checks. Not proof of coding quality or real-service behavior. No assignments changed. Costs use confirmed rates, cache-miss pricing and conservative reservations for uncertain calls. Codex uses subscription allowance; no USD equivalence is inferred.'
    };
    store.put('local_settings', report);
    active.set(key, controller);
    pending = run(report, controller).finally(() => {
      active.delete(key);
      pending = null;
    });
    return report;
  }
  async function run(report, controller) {
    const save = () => store.put('local_settings', report);
    try {
      // Interleave candidates for every case; identical prompts and repetition counts.
      for (let repeat = 0; repeat < report.repeats; repeat++)
        for (const test of benchmarkCases)
          for (let offset = 0; offset < 2; offset++) {
            const index = (offset + repeat) % 2,
              c = report.candidates[index];
            if (controller.signal.aborted) throw Error('cancelled');
            if (!allowedProviders(report.workspace).includes(c.provider)) throw Error('permissions_changed');
            const prompt = benchmarkPrompt(test),
              inputAllowance = report.cases.find(t => t.id === test.id).inputAllowance;
            const reservation = c.rate
              ? round((inputAllowance * c.rate.inputUsd + maxOutputTokens * c.rate.outputUsd) / 1e6)
              : 0;
            if (report.accountedUsd + reservation > report.budgetUsd + 1e-9) throw Error('budget_exhausted');
            const row = {
              caseId: test.id,
              candidateIndex: index,
              repeat,
              status: 'running',
              pass: false,
              errors: [],
              accountedUsd: reservation,
              uncertain: Boolean(c.rate),
              latencyMs: 0,
              usage: null
            };
            report.results.push(row);
            report.accountedUsd = round(report.accountedUsd + reservation);
            save();
            const started = Date.now(),
              signal = AbortSignal.any([controller.signal, AbortSignal.timeout(benchmarkLimits.timeoutMs)]);
            try {
              let response;
              if (c.provider === 'deepseek') {
                const config = await credentials();
                if (!config.enabled || !config.apiKey) throw Error('connection_disabled');
                // Rates must still match the approved quote before each paid dispatch.
                if (hash(rates().find(r => r.model === c.model)) !== hash(c.rate)) throw Error('prices_changed');
                response = await callDeepseek({ candidate: c, prompt, rate: c.rate, credentials: config, signal });
              } else {
                const directory = join(dataDir, 'benchmark-scratch', report.id.slice(10));
                await mkdir(directory, { recursive: true, mode: 0o700 });
                let usage = null,
                  toolUsed = false;
                const output = await callCodex({
                  run: {
                    type: 'decision',
                    provider: 'codex',
                    model: c.model,
                    effort: c.effort,
                    allowEdits: false,
                    benchmarkTextOnly: true
                  },
                  prompt,
                  directory,
                  artifactDir: join(directory, `${repeat}-${test.id}-${index}`),
                  signal,
                  onEvent: event => {
                    if (event.type === 'usage') {
                      const u = event.usage;
                      if (Number.isSafeInteger(u?.input_tokens) && Number.isSafeInteger(u?.output_tokens))
                        usage = { inputTokens: u.input_tokens, outputTokens: u.output_tokens };
                    }
                    if (['command_execution', 'file_change', 'web_search', 'mcp_tool_call'].includes(event.type))
                      toolUsed = true;
                  }
                });
                response = { output, usage, actualUsd: 0, toolUsed };
              }
              if (response.actualUsd !== null && Number.isFinite(response.actualUsd) && response.actualUsd >= 0) {
                report.accountedUsd = round(report.accountedUsd - reservation + response.actualUsd);
                row.accountedUsd = response.actualUsd;
                row.uncertain = false;
              }
              row.usage = response.usage;
              row.output =
                typeof response.output === 'string'
                  ? response.output.slice(0, 32000)
                  : JSON.stringify(response.output).slice(0, 32000);
              const grade = gradeBenchmark(test, response.output);
              row.pass = grade.pass && !response.truncated && !response.toolUsed;
              row.errors = [
                ...grade.errors,
                ...(response.truncated ? ['Output truncated or incomplete'] : []),
                ...(response.toolUsed ? ['Used tools in a text-only assessment'] : [])
              ];
              row.status = 'completed';
              if (
                c.rate &&
                (row.uncertain ||
                  response.actualUsd > reservation ||
                  response.usage?.inputTokens > inputAllowance ||
                  response.usage?.outputTokens > maxOutputTokens)
              )
                throw Error('uncertain_or_excess_usage');
            } catch {
              row.status = 'failed';
              row.pass = false;
              row.errors.push(
                'Call failed, timed out, or usage could not be bounded. No retry; any uncertain reservation is retained.'
              );
              throw Error('call_failed');
            } finally {
              row.latencyMs = Date.now() - started;
              save();
            }
          }
      report.status = 'completed';
    } catch {
      report.status = controller.signal.aborted ? 'cancelled' : 'stopped';
    } finally {
      report.finishedAt = new Date().toISOString();
      save();
      onFinished(report);
    }
  }
  function cancel(id) {
    if (!active.has(id)) throw fail('Benchmark is no longer running.', 409);
    active.get(id).abort();
    return { cancelled: true };
  }
  return { quote, start, list, cancel, wait: () => pending };
}
