const usd = n => `$${Number(n ?? 0).toFixed(6)}`;
export function benchmarkMarkup(reports, escape) {
  return `<section class="panel" aria-labelledby="benchmark-heading"><h2 id="benchmark-heading">Live prompt benchmarks</h2><p>Compare two model/effort combinations on four synthetic decision cases: permissions, unanswered questions, exact-build confirmation and shared answers. No project data is sent and no ticket assignments change.</p><button class="button" type="button" data-action="benchmark-new">Compare models & review cost</button><p class="hint">Separate API cap (maximum $1 per benchmark); up to 24 calls. Codex consumes subscription allowance. Small-sample checks do not prove coding quality. Results are local and excluded from workspace backups.</p>${(reports ?? []).map(r => `<article><h3>${escape(r.status)} · ${escape(new Date(r.createdAt).toLocaleString())}</h3><p>${r.results.length} / ${r.calls} attempts · ${usd(r.accountedUsd)} recorded / reserved · API cap ${usd(r.budgetUsd)}${r.results.some(x => x.uncertain) ? ' · uncertain call reservation retained' : ''}</p>${r.status === 'running' ? `<button class="button" type="button" data-action="benchmark-cancel" data-id="${escape(r.id)}">Stop benchmark</button>` : ''}${r.summary.map(c => `<p><strong>${escape(c.provider)} · ${escape(c.model)} · ${escape(c.effort)}</strong><br>${c.passed} / ${c.attempts} passed (${c.expected} planned) · ${c.inputTokens} input / ${c.outputTokens} output tokens across ${c.usageReportedCalls} reporting call(s) · ${c.meanLatencyMs === null ? 'No timing' : `${(c.meanLatencyMs / 1000).toFixed(1)} s mean`} · ${c.provider === 'codex' ? 'Subscription allowance' : usd(c.accountedUsd) + ' recorded / reserved'}</p>`).join('')}<details><summary>Case results & limitations</summary><p>${escape(r.limitations)}</p><p>Source: ${escape(r.sourceSha256.slice(0, 12))} · ${escape(r.suite)} · Build ${r.buildInfo.build}</p>${r.results.map(x => `<p>${escape(x.caseId)} · candidate ${x.candidateIndex + 1} · repetition ${x.repeat + 1}: <strong>${x.pass ? 'Passed' : 'Failed / incomplete'}</strong>${x.errors.length ? ` — ${escape(x.errors.join('; '))}` : ''}</p>${x.output ? `<details><summary>Model answer</summary><pre class="prewrap">${escape(x.output)}</pre></details>` : ''}`).join('')}</details></article>`).join('')}</section>`;
}
export function createBenchmarkUI({ state, api, openDialog, escape, refresh, notify, modal }) {
  let choices = [],
    plan = null,
    request = null;
  async function handleAction(action, id) {
    if (action === 'benchmark-new') {
      const { models } = await api('/api/benchmarks/options', undefined, 'GET'),
        allowed = state.data.providerPolicies[state.workspace];
      choices = [];
      plan = null;
      if (allowed.includes('deepseek') && state.data.connections.deepseek.available)
        for (const model of new Set([
          state.data.connections.deepseek.model,
          ...state.data.billingRates.filter(r => r.model.startsWith('deepseek-')).map(r => r.model)
        ]))
          for (const effort of ['none', 'low', 'high']) choices.push({ provider: 'deepseek', model, effort });
      if (allowed.includes('codex') && state.data.connections.codex.available)
        for (const m of models)
          for (const effort of m.efforts) choices.push({ provider: 'codex', model: m.model, effort });
      const select = (index, label) =>
        `<div class="field"><label for="benchmark-candidate-${index}">${label} *</label><select id="benchmark-candidate-${index}" name="candidate${index}" required>${choices.map((c, i) => `<option value="${i}" ${i === index ? 'selected' : ''}>${escape(c.provider)} · ${escape(c.model)} · ${escape(c.effort)}</option>`).join('')}</select></div>`;
      openDialog(
        'benchmark',
        '',
        'Compare model quality & cost',
        `<p>Text-only synthetic cases in ${escape(state.workspace)}. No real tickets, mailbox data or account actions. Both combinations receive identical cases and prompts.</p>${choices.length < 2 ? '<p class="notice">Connect an allowed provider first. DeepSeek also needs confirmed model prices in Spending controls.</p>' : `<form id="benchmark-form" action="/api/benchmarks/quote" method="post" aria-labelledby="benchmark-form-title"><h2 id="benchmark-form-title">Choose the comparison</h2>${select(0, 'Baseline')}${select(1, 'Candidate')}<div class="field"><label for="benchmark-cap">Total API cap · USD *</label><input id="benchmark-cap" name="budgetUsd" type="number" min="0" max="1" step="0.01" value="0.25" required aria-describedby="benchmark-cap-help"><p id="benchmark-cap-help" class="hint">Use $0 for Codex-only comparisons. This caps dispatch using confirmed prices and conservative reservations; provider billing remains authoritative.</p></div><div class="field"><label for="benchmark-repeats">Repetitions per case *</label><select id="benchmark-repeats" name="repeats"><option value="1">1 · 8 total calls</option><option value="2">2 · 16 total calls</option><option value="3">3 · 24 total calls</option></select></div><button class="button primary" type="submit">Preview cost · no calls yet</button></form>`}`,
        'LIVE PROMPT BENCHMARK'
      );
    } else if (action === 'benchmark-start') {
      if (!plan || !request) throw Error('Preview the benchmark cost first.');
      await api('/api/benchmarks', { ...request, quoteKey: plan.quoteKey, approve: true });
      plan = null;
      modal.close();
      state.view = 'spending';
      await refresh();
      notify('Benchmark started. No ticket assignments will change.');
    } else if (action === 'benchmark-cancel') {
      await api(`/api/benchmarks/${id}/cancel`, {});
      await refresh();
      notify('Stopping benchmark; any uncertain API reservation stays counted.');
    } else return false;
    return true;
  }
  async function handleSubmit(form, values) {
    if (form.id !== 'benchmark-form') return false;
    request = {
      workspace: state.workspace,
      budgetUsd: Number(values.budgetUsd),
      repeats: Number(values.repeats),
      candidates: [choices[Number(values.candidate0)], choices[Number(values.candidate1)]]
    };
    plan = await api('/api/benchmarks/quote', request);
    openDialog(
      'benchmark',
      '',
      'Approve this benchmark',
      `<p>${plan.calls} calls across four cases, ${plan.repeats} repetition(s). ${plan.subscriptionCalls} calls use Codex subscription allowance.</p><ul>${plan.candidates.map(c => `<li>${escape(c.provider)} · ${escape(c.model)} · ${escape(c.effort)}</li>`).join('')}</ul><p><strong>API reservation: ${usd(plan.reservationUsd)}. Total API cap: ${usd(plan.budgetUsd)}.</strong></p><p>At most ${plan.maxOutputTokens} output tokens and ${plan.timeoutMs / 1000} seconds per call. Calls run serially, with no automatic retries or fallback. Errors or unknown usage stop the benchmark and retain the reservation. Closing this preview starts nothing.</p><button class="button primary" type="button" data-action="benchmark-start">Approve & start · up to ${usd(plan.budgetUsd)}</button>`,
      'LIVE PROMPT BENCHMARK'
    );
    return true;
  }
  return { handleAction, handleSubmit };
}
