import { html } from './html.js';
import { providerIssue } from './run-status.js';
import { runOutcome } from './ui-state.js';
import { riskProbeMarkup } from './risk-first.js';

// The run record shown in run dialogs and ticket history: status, provider
// notices, verification report, result, model selection and activity log.
// Whitespace in these templates sits only between block elements.
export function createRunRecord({ waitingFor, providerName, date }) {
  function providerNotice(run, issue) {
    const running = run.status === 'running';
    const waiting = waitingFor.get(run.id) === issue.at;
    const note = running
      ? `${waiting ? 'You chose to keep waiting. ' : ''}Codex may reconnect within this attempt. The existing 15-minute limit still applies.`
      : 'This message was reported during the previous attempt.';
    return html`<section class="provider-notice" aria-labelledby="provider-heading-${run.id}">
      <h3 id="provider-heading-${run.id}">${issue.capacity ? 'Model at capacity' : 'Provider reported a problem'}</h3>
      <p class="prewrap">${issue.text}</p>
      <p class="hint">${note}</p>
      <div class="actions">${
        running && [
          waiting
            ? html`<span class="hint">Waiting for the provider…</span>`
            : html`<button class="button" data-action="wait-run" data-id="${run.id}">Keep waiting</button>`,
          html`<button class="button danger" data-action="cancel-run" data-id="${run.id}">Cancel run</button>`
        ]
      }${run.provider === 'codex' && html`<button class="button primary" data-action="change-model" data-id="${run.id}">${running ? 'Stop & change model' : 'Choose another model'}</button>`}</div>
      <p class="hint">Changing models opens a review screen. A new attempt starts only when you confirm it.</p>
    </section>`;
  }

  function controls(run) {
    const running = run.status === 'running';
    if (run.type === 'decision')
      return (
        running &&
        html`<button class="button danger" data-action="cancel-run" data-id="${run.id}">Cancel assessment</button>`
      );
    const issue = providerIssue(run);
    if (issue) return providerNotice(run, issue);
    return (
      running &&
      html`<p class="hint">Working… progress is saved locally. You can close this dialog.</p>
      <button class="button danger" data-action="cancel-run" data-id="${run.id}">Cancel run</button>`
    );
  }

  function verificationReport(run) {
    const { report } = run;
    const targeted = report.targets?.files?.length > 0;
    const fingerprint = targeted
      ? report.targets.sha256
      : report.source?.files?.length
        ? report.source.sha256
        : 'Not configured';
    return html`<details open>
      <summary>Automated verification · ${report.passed ? 'Passed' : 'Failed'}</summary>
      <p class="hint">No AI call · ${report.coverage} · ${report.endedAt}</p>
      <ul>${report.checks.map(check => html`<li>${check.passed ? '✓' : '✗'} ${check.name}${check.error && `: ${check.error}`}${check.tests && html`<p class="hint">${check.tests.status === 'observed' ? (check.tests.count === null ? 'Runner reported test execution.' : `Runner reported ${check.tests.count} passing tests.`) : check.tests.status === 'zero' ? 'No tests ran.' : 'The runner did not report a recognized test count; execution count is unknown.'}</p>`}</li>`)}</ul>
      ${report.regression && html`<p>Regression proof · ${report.regression.status}: ${report.regression.reason}</p><p class="hint">${report.regression.limitation ?? ''}</p>`}
      ${(report.warnings ?? []).map(warning => html`<p class="hint">${warning}</p>`)}
      ${report.limitations.map(item => html`<p class="hint">${item}</p>`)}
      <p class="hint">Tested ${targeted ? 'target' : 'source'} fingerprint: ${fingerprint}</p>
      <ul>${(run.artifacts ?? []).map(artifact => html`<li><a href="/api/runs/${run.id}/artifacts/${artifact.id}/download" download>${artifact.filename}</a></li>`)}</ul>
    </details>`;
  }

  function resultSummary(result) {
    return html`<p class="prewrap">${result.summary}</p>
      ${Array.isArray(result.deliveryDecisions) && result.deliveryDecisions.length > 0 && html`<h3>Reported decisions</h3><ul>${result.deliveryDecisions.map(d => html`<li><strong>${d?.choice}</strong> — ${d?.reason}</li>`)}</ul>`}
      ${
        result.deliverables?.length > 0 &&
        html`<h3>Deliverables & evidence</h3>
        <ul>${result.deliverables.map(item => html`<li class="prewrap">${item}</li>`)}</ul>`
      }
      ${
        result.questions?.length > 0 &&
        html`<h3>Questions</h3>
        <ul>${result.questions.map(question => html`<li>${question}</li>`)}</ul>`
      }`;
  }

  // What a failed claim check compared, and the worker result it rejected.
  function claimCheckDetails(run) {
    const check = run.claimCheck;
    return html`<details>
      <summary>Claim check details</summary>
      <ul>${check.failures.map(failure => html`<li>${failure}</li>`)}</ul>
      ${(check.mismatches ?? []).map(
        item => html`<h4>Claimed (exit ${item.claimedExit})</h4>
          <pre>${item.claimed}</pre>
          <p class="hint">Compared as: ${item.compared}</p>
          ${
            item.closest.length > 0
              ? html`<h4>Nearest recorded commands</h4>
                  ${item.closest.map(entry => html`<pre>${entry.command}</pre><p class="hint">exit ${entry.exitCode} · compared as: ${entry.compared}</p>`)}`
              : html`<p class="hint">No recorded command shares its start.</p>`
          }`
      )}
      ${run.rejectedResult && html`<h4>Rejected worker result</h4><pre>${JSON.stringify(run.rejectedResult, null, 2).slice(0, 20000)}</pre>`}
    </details>`;
  }

  function routing(run) {
    const choice = run.routing.choice === 'recommendation' ? 'Recommendation used' : 'Manual override';
    return html`<details>
      <summary>Model selection · ${choice}</summary>
      <p>${run.routing.policyVersion} · ${run.routing.difficulty} difficulty</p>
      <ul>${run.routing.reasons.map(reason => html`<li>${reason}</li>`)}</ul>
    </details>`;
  }

  function activityText(events) {
    return events
      .map(event => `[${date(event.at)}] ${event.type}: ${event.usage ? JSON.stringify(event.usage) : event.text}`)
      .join('\n\n');
  }
  function activity(run) {
    if (run.deferredEvents)
      return html`<details data-run-activity="${run.id}"><summary>Activity & usage (${run.deferredEvents})</summary><pre role="status">Loading activity…</pre></details>`;
    return html`<details><summary>Activity & usage (${run.events.length})</summary><pre>${activityText(run.events)}</pre></details>`;
  }
  async function loadActivity(panel, api) {
    const id = panel.dataset?.runActivity;
    if (!id || !panel.open || panel.dataset.loading) return;
    const pre = panel.querySelector('pre');
    panel.dataset.loading = 'true';
    try {
      const { events } = await api('/api/runs/' + encodeURIComponent(id) + '/activity', undefined, 'GET');
      pre.textContent = activityText(events);
      delete panel.dataset.runActivity;
    } catch {
      pre.textContent = 'Activity unavailable. Close and reopen to retry.';
    } finally {
      delete panel.dataset.loading;
    }
  }

  function modelLine(run) {
    const access = run.allowEdits ? 'Project edits allowed' : 'Read-only';
    const model = run.model
      ? ` · ${run.model}`
      : run.provider === 'local'
        ? ' · No model call'
        : ' · Provider default model';
    const effort = run.provider === 'codex' ? ` · ${run.effort} effort` : '';
    return html`<p class="hint">${access}${model}${effort}</p>`;
  }

  /** @returns {string} */
  function runMarkup(run) {
    const result = run.result;
    const recovered =
      'Recovered the saved blocked response without another AI call. Verification remains pending. The original invalid-result failure is retained in the recovery receipt.';
    return String(html`<article class="run-output">
      <div class="actions"><span class="badge ${run.status === 'succeeded' ? '' : 'neutral'}">${runOutcome(run)}</span><strong>${run.phaseName}</strong><span class="hint">${providerName(run.provider)} · ${date(run.startedAt)}</span></div>
      ${controls(run)}
      ${run.recovery?.kind === 'missing_request' && html`<p class="notice" role="status">${recovered}</p>`}
      ${run.error && html`<p class="error">${run.error}</p>`}
      ${run.claimCheck && !run.claimCheck.passed && claimCheckDetails(run)}
      ${run.report && verificationReport(run)}
      ${riskProbeMarkup(run)}
      ${run.testIntegrity?.findings?.length > 0 && html`<details open><summary>Test integrity · ${run.testIntegrity.passed ? 'Review warnings' : 'Failed'}</summary><ul>${run.testIntegrity.findings.map(f => html`<li>${f.path}: ${f.text}</li>`)}</ul><p class="hint">${run.testIntegrity.limitations}</p></details>`}
      ${run.unit && html`<p><strong>${run.unit.repair ? 'Review correction' : 'Implementation step ' + (run.unit.index + 1) + ' of ' + run.unit.total}</strong> · ${run.unit.passed.length} local steps passed · ${run.tokenAllowance.toLocaleString()} tokens allocated</p>`}
      ${run.contractExperiments && html`<p><strong>Contract comparison</strong> · ${run.contractExperiments.field} · ${run.contractExperiments.applied ? 'Applied for full verification' : 'Testing disposable copies'}</p><ol>${run.contractExperiments.attempts.map(a => html`<li>${a.strategy === 'restore-field' ? 'Restore the missing field' : 'Restore the field and correct the expected value'} · ${a.passed ? 'Passed' : 'Failed'} · ${a.count} tests</li>`)}</ol>${run.contractExperiments.negativeControl && html`<p>The original implementation still failed the protected assertions.</p>`}`}
      ${run.unitBudget && !run.unitBudget.localComparison && html`<p class="hint">${run.unitBudget.failure ? 'Local correction' : 'Implementation'} · ${run.unitBudget.reviewReserve.toLocaleString()} tokens reserved for review${run.unitBudget.borrowed ? ' · ' + run.unitBudget.borrowed.toLocaleString() + ' tokens available from later steps' : ''}</p>`}
      ${run.unitBudget?.context && html`<p class="hint">Estimated context · ${run.unitBudget.context.toLocaleString()} tokens · Worker allowance · ${run.unitBudget.allowance.toLocaleString()} tokens${run.unitBudget.recovered ? ' · Includes ' + run.unitBudget.recovered.toLocaleString() + ' extra tokens for one recovery' : ''}</p>`}
      ${run.unitBudget?.attempt && !run.unitBudget.localComparison && html`<p class="hint">Correction ${run.unitBudget.attempt} of 3 · ${run.unitBudget.correctionSpent.toLocaleString()} of ${run.unitBudget.correctionCap.toLocaleString()} correction tokens already used. ${run.unitBudget.failure.target === 'test-contract' ? 'Check the test against the expected behaviour first.' : 'Check the implementation first.'}</p>${run.unitBudget.failure.replacement && html`<p>Previously failing · ${run.unitBudget.failure.cleared.join(', ')}<br>New failure · ${run.unitBudget.failure.introduced.join(', ')}</p>`}`}
      ${run.diagnosis?.strategy === 'production' && html`<p><strong>Production repair</strong> · Peyton froze the regression test. The control cleared ${run.diagnosis.affected.length} of ${run.diagnosis.assertions} failures. ${run.diagnosis.residual.length ? 'The remaining assertions still failed in the control.' : ''} Only a change to the traced application code can advance this step.</p>`}
      ${run.diagnosis && run.diagnosis.strategy !== 'production' && html`<p><strong>Isolated test replay</strong> · Failed at line ${run.diagnosis.line}. ${run.diagnosis.previousReached && html`The earlier assertion at line ${run.diagnosis.previousReached} passed. `}${run.diagnosis.strategy === 'alternative' && html`Peyton is trying a different approach. `}${run.diagnosis.experiment === 'match-write-key' ? 'Matching the read and write keys' : 'Repeating the test'} ${run.diagnosis.comparisonLine ? 'failed at line ' + run.diagnosis.comparisonLine : run.diagnosis.comparison === 'passed' ? 'passed' : 'was inconclusive'}. Only the full project checks count towards verification.</p>`}
      ${run.unitProgress && html`<p><strong>${run.unitProgress.passed.length} steps passed local checks</strong> · ${run.unitProgress.final ? 'Full change ready for independent review' : 'Next step can start within the remaining budget'}</p>`}
      ${run.buildSteps && html`<details><summary>${run.buildSteps.ids.length} implementation steps · ${run.buildSteps.commands === 0 ? 'Production patch only' : run.buildSteps.commands === 1 ? '1 narrow lookup before editing' : run.buildSteps.commands + ' initial lookups'}</summary><p>${run.buildSteps.from ? 'Peyton reused the investigation at this Git checkpoint.' : 'Peyton indexed the current working copy.'} The forecast counts cached input once per turn. All reported tokens count towards the limit.</p><ol>${run.buildSteps.checks.map(step => html`<li>${step.id} · ${step.method}</li>`)}</ol>${run.exploration && html`<p>${run.exploration.reason}. ${run.exploration.patchOnly ? 'Peyton passed the source and test context to a patch-only worker with' : 'Peyton redirected the worker with'} ${run.exploration.remaining.toLocaleString()} implementation tokens left.</p>`}</details>`}
      ${run.toolEfficiency && html`<details><summary>Tool output measurements</summary><p>${run.toolEfficiency.completed} completed tools · ${run.toolEfficiency.outputBytes} measured output bytes · ${run.toolEfficiency.largeOutputs} outputs over 32 KB. Output bodies are not retained for these measurements.</p></details>`}
      ${result && resultSummary(result)}
      ${run.routing && routing(run)}
      ${(run.events.length > 0 || !!run.deferredEvents) && activity(run)}
      ${run.planHold && html`<p class="notice">${run.planHold}</p>`}
      ${run.type === 'scope' && result && html`<p class="hint">${result.tickets.length} draft tickets · ${run.imported ? 'Imported' : 'Awaiting your review'}</p>`}
      ${modelLine(run)}
    </article>`);
  }

  /** Re-renders a run record in place, keeping focus and an open details panel. */
  function updateRunView(container, run) {
    const focused = document.activeElement;
    const inside = container.contains(focused);
    const action = inside ? focused.dataset.action : null;
    const expanded = container.querySelector('details')?.open;
    container.innerHTML = runMarkup(run);
    if (expanded && container.querySelector('details')) container.querySelector('details').open = true;
    if (action) container.querySelector(`[data-action="${CSS.escape(action)}"]`)?.focus();
    else if (inside && focused.tagName === 'SUMMARY') container.querySelector('summary')?.focus();
  }

  return { runMarkup, updateRunView, loadActivity };
}
