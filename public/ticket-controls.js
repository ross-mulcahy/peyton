import { authenticatedMarkup, testAuthenticatedPair } from './authenticated-pair.js';
import { appConnectorMarkup, createAppConnectorUI } from './app-connector.js';
import { html } from './html.js';
import {
  ticketSignals,
  primaryAction,
  ticketStatusSummary,
  runOutcome,
  decisionAction,
  decisionReceipt,
  livePlanOf
} from '/ui-state.js';
import { reworkPlan, reworkPlanMarkup } from '/rework-plan.js';
import { blockerGuidance, blockerMarkup, blockerActions } from '/blocker-guidance.js';
import { unblockedBy } from '/next-step.js';
import { guidanceMarkup } from '/ticket-guidance.js';
import { reviseButton } from '/ticket-revise.js';
import { ownerFileRequest } from '/owner-file.js';
export const unresolved = ticket =>
  (ticket.decisionReviews ?? []).some(review =>
    ['pending', 'awaiting_provider', 'running', 'ready', 'failed', 'interrupted'].includes(review.status)
  );
const actionName = action =>
  ({
    authorize: 'Approve the specific access below and continue work',
    no_change: 'Explanation only · no work starts',
    resume: 'Resume ticket automatically',
    reopen: 'Reopen affected work',
    revise: 'Create a revised ticket',
    follow_up: 'Create follow-up tickets',
    ready_for_review: 'Send to final review',
    clarify: 'Ask follow-up questions'
  })[action] ?? action;
export function createTicketControls({
  state,
  $,
  escape,
  api,
  openDialog,
  refresh,
  notify,
  ticketDialog,
  runDialog,
  automationUI
}) {
  const connectorUI = createAppConnectorUI({ api, openDialog, refresh, ticketDialog, notify });
  const latest = ticket => ticket.decisionReviews?.at(-1);
  function proposalMarkup(ticket, review) {
    const p = review.proposal;
    if (!p) return '';
    const documents = state.data.runs.find(run => run.id === review.runId)?.context?.projectKnowledge?.documents ?? [];
    const answers = (p.questionAnswers ?? [])
      .map(
        answer =>
          `<article class="panel"><h3>Answer found in project context</h3><p>${escape(ticket.questions.find(question => question.id === answer.questionId)?.question || 'Existing question')}</p><p class="prewrap">${escape(answer.answer)}</p><details><summary>Source evidence</summary>${answer.sourceIds
            .map(id => {
              const source = documents.find(source => source.sourceId === id);
              return source
                ? `<p><strong>${escape(source.sourceTicket)} · ${escape(source.title)}</strong></p><p class="prewrap">${escape(source.text)}</p>`
                : '<p>Source unavailable. Request a fresh review.</p>';
            })
            .join('')}</details></article>`
      )
      .join('');
    const questions = p.questions?.length
      ? `<h3>Questions Peyton proposes asking</h3><ul>${p.questions.map(q => `<li>${escape(q)}</li>`).join('')}</ul>`
      : '';
    const rationale =
      questions || p.summary.length > 600
        ? `<details><summary>Why Peyton recommends this · evidence and limitations</summary><p class="prewrap">${escape(p.summary)}</p></details>`
        : `<p class="prewrap">${escape(p.summary)}</p>`;
    const file = p.action === 'authorize' ? ownerFileRequest(p.permissionRequest) : null;
    const permission = file
      ? `<section class="notice" aria-label="Requested file access"><h4>What you are allowing</h4><p>Read-only access to one file you supplied: <strong>${escape(file.path)}</strong></p><p>Not its folder or any other file. Peyton never changes, moves or deletes it, and records its size and fingerprint when you click. Peyton never allows this by itself, at any autopilot level.</p><p><strong>What Peyton will do with it:</strong></p><ul>${p.permissionRequest.actions.map(a => `<li>${escape(a.replaceAll('_', ' '))}</li>`).join('')}</ul></section>`
      : p.action === 'authorize'
        ? `<section class="notice" aria-label="Requested project access"><h4>What you are allowing</h4><p><strong>${escape(p.permissionRequest.resource)}</strong></p><ul>${p.permissionRequest.actions.map(a => `<li>${escape(a.replaceAll('_', ' '))}</li>`).join('')}</ul><p><strong>Limits:</strong> ${escape(p.permissionRequest.limits)}</p><p>Applies only to ${escape(state.data.projects.find(project => project.id === ticket.projectId)?.name)} and its current project folder. This is permission to perform these actions; it does not mean they have been implemented or tested.</p></section>`
        : '';
    const fields =
      p.action === 'revise'
        ? `<h3>Proposed revision ${ticket.revision + 1}</h3><p class="hint">Approval resets phase progress. Original requirements and run evidence remain in history.</p><table class="change-comparison"><thead><tr><th>Field</th><th>Current</th><th>Proposed</th></tr></thead><tbody>${['title', 'requirements', 'acceptance'].map(field => `<tr><th>${escape(field)}</th><td class="prewrap">${escape(ticket[field])}</td><td class="prewrap">${escape(p.revision[field])}</td></tr>`).join('')}<tr><th>Phases</th><td>${escape(ticket.phases.map(p => p.name).join(' → '))}</td><td>${escape(p.revision.phases.join(' → '))}</td></tr></tbody></table>`
        : '';
    return `<p><strong>${escape(p.questionAnswers?.length && p.action === 'no_change' ? 'Reuse established project answers' : actionName(p.action))}</strong></p>${permission}${questions}${rationale}${answers}${fields}${p.action === 'reopen' ? `<p>Reopen: ${escape(ticket.phases.find(phase => phase.id === p.phaseId)?.name ?? 'Unknown phase')}, and its subsequent phases.</p>` : ''}${p.tickets?.map(draft => `<article class="panel"><h3>${escape(draft.title)}</h3><p class="prewrap">${escape(draft.requirements)}</p><p class="prewrap">Acceptance: ${escape(draft.acceptance)}</p><p>Phases: ${escape(draft.phases.join(' → '))}</p></article>`).join('') || ''}`;
  }
  function reviewMarkup(ticket) {
    const review = latest(ticket);
    if (!review)
      return '<p class="hint">Saving an answer or decision queues a read-only Peyton assessment. Recommendations require your approval.</p>';
    const action = decisionAction(ticket, review.proposal);
    const approval =
      review.status === 'ready'
        ? `<p><strong>Who acts next:</strong> You</p><p><strong>When you click:</strong> ${escape(action.next)}</p>${['authorize', 'resume', 'reopen'].includes(review.proposal?.action) ? '<p class="hint">Spending approvals, global pause and genuine blockers still apply. The result below will say whether work started or is waiting.</p>' : ''}<form id="decision-resolution-form" aria-label="Respond to Peyton" action="/api/tickets/${ticket.id}/decision-reviews/${review.id}/resolve" method="post"><input type="hidden" name="reviewId" value="${review.id}"><input type="hidden" name="resolution" value="approve">${review.proposal?.action === 'authorize' && ownerFileRequest(review.proposal.permissionRequest) ? `<input type="hidden" name="ownerFile" value="${escape(ownerFileRequest(review.proposal.permissionRequest).path)}">` : ''}${review.proposal?.action === 'clarify' ? review.proposal.questions.map((q, i) => `<div class="field"><label for="clarification-answer-${i}">${escape(q)} · required</label><textarea id="clarification-answer-${i}" name="clarificationAnswer-${i}" required maxlength="10000" rows="3"></textarea></div>`).join('') : ''}<button class="button primary" type="submit">${escape(action.label)}</button></form>`
        : '';
    return `<section class="panel" aria-labelledby="decision-review-heading"><h3 id="decision-review-heading">Peyton’s decision review</h3><p role="status">${escape({ pending: review.waitForAnswers && ticket.questions.some(q => !q.answer) ? 'Answers saved. Answer the remaining questions below for one combined review.' : 'Saved · combining recent edits before one review; active work finishes first.', running: 'Peyton is reviewing your answers and decisions.', ready: action.waiting, applied: decisionReceipt(review, state.data), dismissed: 'Assessment dismissed. No proposed changes applied.', awaiting_provider: 'Saved · choose a provider to complete the review.', failed: 'Review failed. Your answers and decisions are saved.', interrupted: 'Review interrupted. Retry when ready.', superseded: 'A newer assessment replaces this review.' }[review.status])}</p>${review.localAssessment ? '<p class="hint">Prepared directly from the worker’s structured request. No extra AI review call.</p>' : ''}${review.recovery ? '<p class="hint">Recovered the saved response without another model call. Long phase instructions were retained in requirements; phase names were shortened. The original failed run remains in history.</p>' : ''}${review.error ? `<p class="notice">${escape(review.error)}</p>` : ''}${review.proposal ? (review.status === 'ready' ? proposalMarkup(ticket, review) : `<details><summary>Decision and evidence</summary>${proposalMarkup(ticket, review)}</details>`) : ''}${approval}<div class="actions">${review.runId || review.sourceRunId ? `<button class="button" type="button" data-action="run" data-id="${review.runId || review.sourceRunId}">${review.localAssessment ? 'View worker request' : 'View assessment run'}</button>` : ''}${review.status === 'failed' && review.error?.startsWith('Peyton returned an invalid decision review') ? `<button class="button" type="button" data-action="decision-recover" data-id="${ticket.id}">Recover saved proposal · no model call</button>` : ''}${['ready', 'awaiting_provider', 'failed', 'interrupted'].includes(review.status) ? `<button class="button" type="button" data-action="decision-retry" data-id="${ticket.id}">Request a fresh review</button>` : ''}${['ready', 'pending', 'awaiting_provider', 'failed', 'interrupted'].includes(review.status) ? `<button class="text-button" type="button" data-action="decision-dismiss" data-id="${ticket.id}">Dismiss assessment</button>` : ''}</div>${['awaiting_provider', 'failed', 'interrupted'].includes(review.status) ? `<form id="decision-provider-form" action="/api/runs" method="post"><input type="hidden" name="ticketId" value="${ticket.id}"><input type="hidden" name="decisionReviewId" value="${review.id}"><input type="hidden" name="effort" value="low"><div class="field"><label for="decision-provider">Assessment provider</label><select id="decision-provider" name="provider" required><option value="">Choose a connected provider</option>${(state.data.providerPolicies[ticket.workspace] ?? []).map(provider => `<option value="${provider}" ${state.data.connections[provider]?.available ? '' : 'disabled'}>${provider === 'codex' ? 'Codex · ChatGPT allowance' : `${provider === 'openrouter' ? 'OpenRouter' : 'DeepSeek'} · paid approval required`}${state.data.connections[provider]?.available ? '' : ' · setup needed'}</option>`).join('')}</select></div><button class="button" type="submit">Start decision review</button></form>` : ''}${review.createdTicketIds?.length ? `<p>Created follow-up tickets:</p>${review.createdTicketIds.map(id => `<button class="button" type="button" data-action="ticket" data-id="${id}">${escape(state.data.tickets.find(t => t.id === id)?.title ?? 'Follow-up in Trash')}</button>`).join('')}` : ''}</section>`;
  }
  function summaryText(key, ticket) {
    const run = state.data.runs.filter(run => run.ticketId === ticket.id).at(-1);
    if (key === 'progress')
      return `Live Progress · ${run?.status === 'running' ? 'Running' : run ? 'Last run finished' : 'No runs'}`;
    if (key === 'queue')
      return `Queue & Spending · ${(state.data.queue ?? []).find(job => job.ticketId === ticket.id && !['completed', 'cancelled'].includes(job.status))?.status ?? 'Not queued'} · $${Number(state.data.spending?.[ticket.id]?.spentUsd ?? 0).toFixed(2)}`;
    if (key === 'questions')
      return `Questions & Decisions · ${ticket.questions.filter(q => !q.answer).length} unanswered${latest(ticket) ? ` · Peyton review ${latest(ticket).status.replaceAll('_', ' ')}` : ''}`;
    return `Run History & Deliverables · ${state.data.runs.filter(run => run.ticketId === ticket.id).length} runs`;
  }
  function readText(title, value) {
    const section = document.createElement('section');
    section.className = 'ticket-copy';
    const content =
      value?.trim() || (title === 'Description' ? 'No requirements added yet.' : 'No acceptance criteria added yet.');
    section.innerHTML = html`<h2>${title}</h2>${content.length > 700 ? html`<p class="prewrap text-preview">${content.slice(0, 420)}…</p><details class="full-copy"><summary>Read full ${title.toLowerCase()}</summary><p class="prewrap">${content}</p></details>` : html`<p class="prewrap">${content}</p>`}`;
    return section;
  }
  function isEditing() {
    return (
      Boolean($('#modal input:focus, #modal textarea:focus, #modal select:focus')) ||
      [...document.querySelectorAll('#modal textarea')].some(input => input.value !== input.defaultValue)
    );
  }
  function sectionOpen(key, ticket, signals) {
    const pref = localStorage.getItem(`peyton-ticket-layout-v2-${key}`);
    let seen = {};
    try {
      seen = JSON.parse(localStorage.getItem(`peyton-ticket-seen-${ticket.id}`) || '{}');
    } catch {
      /* No receipt. */
    }
    const attention =
      (key === 'questions' && (ticket.questions.some(q => !q.answer) || unresolved(ticket))) ||
      (key === 'progress' && state.data.runs.some(run => run.ticketId === ticket.id && run.status === 'running'));
    return (
      (attention && seen[key] !== signals[key]) ||
      pref === 'open' ||
      (key === 'phases' && pref === null && !state.data.runs.some(run => run.ticketId === ticket.id))
    );
  }
  function markSeen(key, ticket, signal) {
    let seen = {};
    try {
      seen = JSON.parse(localStorage.getItem(`peyton-ticket-seen-${ticket.id}`) || '{}');
    } catch {
      /* No receipt. */
    }
    localStorage.setItem(`peyton-ticket-seen-${ticket.id}`, JSON.stringify({ ...seen, [key]: signal }));
  }
  function wrapSection(key, content, parent, ticket, signals, title, hidden = false) {
    const details = document.createElement('details');
    details.className = 'ticket-section';
    details.dataset.ticketSection = key;
    details.dataset.signal = signals[key] || '';
    details.dataset.ticketId = ticket.id;
    details.hidden = hidden;
    details.open = sectionOpen(key, ticket, signals);
    const summary = document.createElement('summary');
    summary.textContent = title || summaryText(key, ticket);
    details.append(summary, content);
    parent.append(details);
    if (details.open) markSeen(key, ticket, signals[key]);
    return details;
  }
  function questionsMarkup(ticket) {
    const pending = ticket.questions.filter(q => !q.answer),
      answered = ticket.questions.filter(q => q.answer);
    const question = q =>
      `<div class="question" data-question-id="${q.id}"><strong>${escape(q.question)}</strong>${q.answer ? `<p class="answer prewrap">${escape(q.answer)}</p>${q.answerSources?.length ? `<p class="hint">From ${q.answerSources.map(source => `<button class="text-button" type="button" data-action="ticket" data-id="${source.ticketId}">PT-${source.ticketId.slice(0, 5).toUpperCase()}</button>`).join(', ')}</p>` : ''}<details><summary>Correct this answer</summary><form data-form="answer" data-id="${q.id}" action="/api/tickets/${ticket.id}/questions/${q.id}" method="post"><input type="hidden" name="expectedAnswer" value="${escape(q.answer)}"><label for="correct-${q.id}">Corrected answer</label><textarea id="correct-${q.id}" name="answer" required maxlength="10000">${escape(q.answer)}</textarea><button class="button" type="submit">Save correction & review</button></form></details>` : `<form data-form="answer" data-id="${q.id}" action="/api/tickets/${ticket.id}/questions/${q.id}" method="post"><label for="answer-${q.id}">Your answer</label><textarea id="answer-${q.id}" name="answer" required maxlength="10000"></textarea><button class="button" type="submit">Save answer</button></form>`}</div>`;
    const currentNotes = ticket.notes.filter(note => !ticket.notes.some(other => other.supersedes === note.id));
    return `${pending.length ? `<div class="actions"><button class="text-button" type="button" data-action="review-project-context" data-id="${ticket.id}">Check shared project context</button></div>` : ''}<div id="decision-review-panel">${unresolved(ticket) || latest(ticket)?.status === 'applied' ? reviewMarkup(ticket) : ''}</div>${pending.length ? `<form id="ticket-answers-form" aria-label="Answer ticket questions" action="/api/tickets/${ticket.id}/answers" method="post">${pending.map(q => `<div class="question"><label for="answer-${q.id}">${escape(q.question)}</label><textarea id="answer-${q.id}" name="answer-${q.id}" required maxlength="10000" rows="3"></textarea><input type="hidden" name="expected-${q.id}" value="${escape(q.answer)}"></div>`).join('')}<button class="button primary" type="submit">${pending.length === 1 ? 'Save answer & review' : 'Save all answers & review'}</button><p class="hint">Answers save together and trigger one review. An unchanged answer does not use another AI call.</p></form>` : ''}${!pending.length && !unresolved(ticket) ? '<p class="hint">No questions or assessments need your attention.</p>' : ''}<details id="ticket-compose"><summary>Add a decision or propose a change</summary><form id="note-form" action="/api/tickets/${ticket.id}/notes" method="post"><div class="field"><label for="ticket-note">Decision, context or proposed change</label><textarea id="ticket-note" name="text" required maxlength="10000" rows="3"></textarea></div>${currentNotes.length ? `<details><summary>Replace an earlier decision</summary><label for="decision-supersedes-ticket">Decision to replace</label><select id="decision-supersedes-ticket" name="supersedes"><option value="">New decision</option>${currentNotes.map(note => `<option value="${note.id}">${escape(note.text.slice(0, 90))}</option>`).join('')}</select></details>` : ''}<p class="hint">Saving queues a Peyton assessment. Changes and execution need approval.</p><button class="button" type="submit">Save decision & review</button></form></details>${answered.length ? `<details><summary>Answered questions (${answered.length})</summary>${answered.map(question).join('')}</details>` : ''}${
      ticket.notes.length || ticket.changeLog?.length || ticket.decisionReviews?.length
        ? `<details><summary>Decisions & assessment history</summary>${ticket.notes
            .toReversed()
            .map(
              note =>
                `<article class="history-entry"><p class="hint">${ticket.notes.some(n => n.supersedes === note.id) ? 'Replaced decision' : 'Current decision'} · ${escape(new Date(note.createdAt).toLocaleString())}</p><p class="prewrap">${escape(note.text)}</p></article>`
            )
            .join('')}${(ticket.changeLog ?? [])
            .filter(e => e.previousText)
            .toReversed()
            .map(
              e =>
                `<article class="history-entry"><p class="hint">Answer corrected · ${escape(e.at)}</p><p class="prewrap">Previous: ${escape(e.previousText)}</p><p class="prewrap">Updated: ${escape(e.text)}</p></article>`
            )
            .join('')}${(ticket.decisionReviews ?? [])
            .toReversed()
            .map(
              review =>
                `<article class="history-entry"><p class="hint">Assessment ${escape(review.status)} · ${escape(review.createdAt)}</p>${review.proposal ? `<p class="prewrap">${escape(review.proposal.summary)}</p>` : ''}${review.approvedPermissionId ? `<p class="notice">${escape(decisionReceipt(review, state.data))}</p>` : ''}${review.feedback ? `<p class="prewrap">Your note: ${escape(review.feedback)}</p>` : ''}${review.runId ? `<button class="text-button" type="button" data-action="run" data-id="${review.runId}">View assessment</button>` : ''}</article>`
            )
            .join('')}</details>`
        : ''
    }`;
  }
  function resultsMarkup(ticket) {
    const run = state.data.runs
      .filter(
        run => run.ticketId === ticket.id && ['execute', 'verification'].includes(run.type) && run.status !== 'running'
      )
      .at(-1);
    if (!run) return '';
    const completion = ticket.completion;
    if (
      ticket.status === 'review' &&
      completion?.revision === ticket.revision &&
      completion.reconciliation?.checkpoint &&
      ticket.verified?.checksRunId === completion.checksRunId
    ) {
      const evidence = completion.reconciliation;
      const observation = evidence.history?.observation;
      return String(
        html`<h3>Automated verification complete</h3><p>${evidence.build ? 'Build ' + evidence.build : 'The reviewed copy'} passed local checks. Peyton confirmed the reviewed files are unchanged.</p>${observation && html`<p>You reported success on Builds ${observation.builds.join(' and ')}. That observation applies to those builds.</p>`}${evidence.followUp && html`<p>Before acceptance, check ${evidence.followUp} against your recorded observation. Peyton left that decision to you.</p>`}<button class="text-button" type="button" data-action="run" data-id="${completion.checksRunId}">View passing checks</button><button class="text-button" type="button" data-action="run" data-id="${completion.reviewRunId}">View independent review</button>`
      );
    }
    const receipt = ticket.recoveryReceipt;
    if (
      receipt?.summary &&
      receipt.revision === ticket.revision &&
      !ticket.executionBlocker &&
      ticket.phases.every(p => p.status === 'completed')
    )
      return String(
        html`<h3>Automated verification complete</h3><p class="prewrap result-summary">${receipt.summary}</p><button class="text-button" type="button" data-action="run" data-id="${run.id}">View earlier report</button>`
      );
    const result = run.result;
    return `<p><strong>${escape(runOutcome(run))}</strong> · This is a run result, not final ticket acceptance.</p><p class="hint">Evidence source: ${run.report ? 'automated verification report' : 'worker report; see the report for observed and simulated checks'}. ${run.revision !== ticket.revision ? 'This report belongs to an earlier ticket revision.' : 'The current ticket status is shown above.'}</p><p class="hint">${escape(run.phaseName)} · ${escape(new Date(run.endedAt || run.startedAt).toLocaleString())}</p><p class="prewrap result-summary">${escape(run.error || result?.summary || 'No structured output was returned.')}</p>${result?.deliverables?.length ? `<details><summary>Deliverables (${result.deliverables.length})</summary><ul>${result.deliverables.map(item => `<li class="prewrap">${escape(item)}</li>`).join('')}</ul></details>` : ''}${run.artifacts?.length ? `<p class="hint">${run.artifacts.length} saved files available in deliverable review.</p>` : ''}<div class="actions"><button class="button" type="button" data-action="review" data-id="${ticket.id}">Review deliverables</button><button class="text-button" type="button" data-action="run" data-id="${run.id}">View run details</button></div>`;
  }
  function statusFacts(ticket) {
    const summary = ticketStatusSummary(ticket, state.data);
    const guide = blockerGuidance(
      ticket,
      summary,
      state.data.projects.find(p => p.id === ticket.projectId)
    );
    return {
      ...summary,
      guide,
      completion:
        ticket.completion?.revision === ticket.revision && !['done', 'review'].includes(ticket.status)
          ? ticket.completion
          : null,
      unblocks: unblockedBy(ticket, state.data.tickets).length
    };
  }
  function statusMarkup(summary) {
    const record = summary.completion;
    const status = leadMarkup(summary);
    if (!record?.gaps?.length) return status;
    const remaining = record.criteria.filter(row => row.state !== 'met').map(row => row.id);
    return (
      status +
      String(
        html`<p><strong>Last evidence check</strong> · ${record.criteria.length - remaining.length} of ${record.criteria.length} criteria supported</p>${remaining.length ? html`<p>Still unverified · ${remaining.join(', ')}</p>` : ''}<p class="hint">Next for Peyton · ${record.next}</p>${record.historicalObservation ? html`<p class="hint">An earlier observation belongs to a different check. Peyton still needs evidence for this build.</p>` : ''}`
      )
    );
  }
  function leadMarkup(summary) {
    const yours = summary.owner === 'You',
      unblocks = summary.unblocks
        ? ` · Unblocks ${summary.unblocks} other ticket${summary.unblocks === 1 ? '' : 's'}`
        : '';
    if (summary.verificationRoute) {
      const route = summary.verificationRoute;
      return String(
        html`<h2>${route.title}</h2><p class="next-step-lead">${route.next}</p>${route.detail && html`<p>${route.detail}</p>`}<p class="hint">${route.repairReady ? 'Select this ticket alone in a local L4 mission. Peyton can correct a separate copy, test it and run one independent review.' : route.kind === 'repair-held' ? 'Check the saved correction run.' : route.kind === 'boundary-held' ? 'Local verification stopped. No live operation ran.' : route.kind === 'boundary' ? 'No new build or model review is needed.' : route.kind === 'testing-result' ? 'No ticket was accepted.' : route.signingReady ? 'Start a local mission for this ticket. Peyton will rebuild, sign and test a separate copy without account access.' : route.kind === 'signing-held' ? 'The signed check is incomplete.' : route.checked === false ? 'Peyton can check the saved build and permissions in a local mission without another model call.' : route.checked ? 'Local verification finished. Live access remains separate.' : route.owner + ' acts next.'}${unblocks}</p>`
      );
    }
    if (summary.guide) return String(blockerMarkup(summary.guide, summary.unblocks, summary));
    return `<h2>${yours ? 'What you need to do' : summary.owner === 'Nobody' ? 'Nothing left to do' : 'Nothing for you right now'}</h2><p class="next-step-lead">${yours || summary.owner === 'Nobody' ? '' : `${escape(summary.owner)} acts next. `}${escape(summary.next)}</p><p class="hint">${escape(summary.headline)}${escape(unblocks)}</p><details class="next-step-details"><summary>Progress & details</summary><dl class="ticket-status-facts"><div><dt>Done</dt><dd>${escape(summary.completed.join(' · ') || 'No phases completed yet.')}</dd></div><div><dt>Still pending</dt><dd>${escape(summary.remaining.join(' · ') || 'Nothing.')}</dd></div>${summary.detail ? `<div><dt>Peyton’s exact words</dt><dd class="prewrap">${escape(summary.detail)}</dd></div>` : ''}</dl></details>`;
  }
  function actionMarkup(ticket, facts) {
    if (facts.guide) return String(blockerActions(facts.guide));
    const action = primaryAction(ticket, state.data);
    const names = {
      inbox: 'Inbox',
      ready: 'Ready',
      in_progress: 'In progress',
      review: 'Ready for review',
      done: 'Done'
    };
    return `<span class="badge ${ticket.status === 'done' ? '' : 'neutral'}">${names[ticket.status] || escape(ticket.status)}</span><button class="button primary" type="button" data-action="${action.key === 'review' ? 'review' : 'ticket-focus-section'}" data-id="${action.key === 'review' ? ticket.id : action.key}">${escape(action.label)}</button><button class="button" type="button" data-action="ask-peyton">Ask about this ticket</button>`;
  }
  function propertiesMarkup(ticket) {
    const job = state.data.queue?.find(
      job => job.ticketId === ticket.id && !['completed', 'cancelled'].includes(job.status)
    );
    const spending = state.data.spending?.[ticket.id];
    return `<h2>Properties</h2><dl class="ticket-property-list"><div><dt>Priority</dt><dd class="priority ${ticket.priority}">${escape(ticket.priority)}</dd></div><div><dt>Worker</dt><dd>${escape({ codex: 'Codex', deepseek: 'DeepSeek', openrouter: 'OpenRouter' }[ticket.provider] ?? 'Manual')}</dd></div><div><dt>Phases</dt><dd>${ticket.phases.filter(p => p.status === 'completed').length} / ${ticket.phases.length} complete</dd></div><div><dt>Revision</dt><dd>${ticket.revision}${ticket.baseline ? ' · Locked' : ' · Editable'}</dd></div>${job ? `<div><dt>Queue</dt><dd>${escape(job.status.replaceAll('_', ' '))}</dd></div>` : ''}${spending?.spentUsd ? `<div><dt>API spend</dt><dd>$${Number(spending.spentUsd).toFixed(4)}</dd></div>` : ''}</dl>`;
  }
  function liveMarkup(ticket) {
    if (ticket.authenticatedPair && !ticket.liveConfirmation) return String(authenticatedMarkup(ticket));
    const gate = ticket.liveConfirmation;
    if (!gate || !['awaiting_confirmation', 'artifact_unavailable', 'confirmed'].includes(gate.status)) return '';
    const a = gate.artifact;
    if (gate.status === 'confirmed')
      return `<h2>Real Gmail confirmed · ${escape(a.label)}</h2><p>Owner confirmed Inbox loading and Refresh on this exact bundle. Final acceptance is still separate.</p>`;
    const reverify = `<form id="live-reverify-form" action="/api/tickets/${ticket.id}/live-confirmation" method="post"><input type="hidden" name="action" value="reverify"><button type="submit" class="text-button">Re-verify current build</button></form>`;
    if (!a || gate.status === 'artifact_unavailable')
      return `<h2>Live confirmation needs an identifiable build</h2><p>${escape(gate.error)}</p>${reverify}`;
    const plan = livePlanOf(ticket.liveConfirmation);
    return `<h2 id="live-heading">Your check: real ${escape(plan.service)} · ${escape(a.label)}</h2><p>Automated checks do not prove ${escape(plan.service)} works. ${escape(plan.instructions || 'Open the app below and check its version and build in About, then answer each question.')}</p><p class="prewrap">${escape(a.path)}</p><form id="live-confirmation-form" aria-labelledby="live-heading" action="/api/tickets/${ticket.id}/live-confirmation" method="post"><input type="hidden" name="sha256" value="${a.sha256}"><div class="field"><label for="live-build">Version and build shown in About (required)</label><input id="live-build" name="observedBuild" required maxlength="100" aria-describedby="live-build-help" autocomplete="off"><p id="live-build-help" class="hint">Enter exactly: ${escape(a.label)}</p></div>${plan.checks
      .map(
        ({ id: key, question: label }) =>
          `<fieldset><legend>${escape(label)}</legend>${[
            ['yes', 'Yes'],
            ['no', 'No']
          ]
            .map(
              ([v, l]) =>
                `<div class="checkbox"><input id="live-${key}-${v}" type="radio" name="check-${key}" value="${v}" required><label for="live-${key}-${v}">${l}</label></div>`
            )
            .join('')}</fieldset>`
      )
      .join(
        ''
      )}<div class="field"><label for="live-feedback">What happened? Required if any check failed.</label><textarea id="live-feedback" name="feedback" maxlength="2000" rows="3"></textarea><p class="hint">Describe the error only. Do not paste credentials, tokens, callback URLs or email contents.</p></div><button type="submit" class="button primary">Save live result & review</button></form><details><summary>Testing a different build?</summary><p>A changed app needs fresh verification before its live result can be saved.</p>${reverify}</details>`;
  }
  function decorateDraft() {
    const form = $('#ticket-form');
    if (!form) return;
    const title = $('#ticket-title').closest('.field');
    form.prepend(title);
    $('#ticket-title').focus({ preventScroll: true });
    $('#modal').scrollTop = 0;
    const project = $('#ticket-project');
    if (project?.type === 'hidden') project.parentElement.querySelector('p')?.remove();
  }
  function decorate(ticket) {
    if (!ticket) return;
    const form = $('#ticket-form'),
      editor = form.closest('section');
    form.prepend($('#ticket-title').closest('.field'));
    const progress = $('#ticket-progress'),
      automation = $('#ticket-automation');
    const questions = $('#note-form').closest('section'),
      history = $('#ticket-runs').closest('section');
    const phases = $('.phase-list').closest('section'),
      planning = $('#ticket-plan-heading').closest('section');
    const deleteButton = form.querySelector('[data-action="delete-item"]');
    const signals = ticketSignals(ticket, state.data);
    state.dialog.renderedTicketAt = ticket.updatedAt;
    $('#ticket-project')?.closest('.field')?.remove();
    const body = $('.dialog-body'),
      layout = document.createElement('div');
    layout.className = 'ticket-layout';
    const main = document.createElement('div');
    main.className = 'ticket-main';
    const secondary = document.createElement('details');
    secondary.className = 'ticket-more context-disclosure';
    secondary.innerHTML = html`<summary>History, files & settings</summary><div class="ticket-secondary"></div>`;
    const secondaryBody = secondary.lastElementChild;
    const properties = document.createElement('aside');
    properties.className = 'ticket-properties';
    properties.setAttribute('aria-label', 'Ticket properties');
    const propertyDisclosure = document.createElement('details');
    propertyDisclosure.className = 'property-disclosure';
    propertyDisclosure.open = false;
    propertyDisclosure.innerHTML = '<summary>Properties</summary><div id="ticket-property-values"></div>';
    properties.append(propertyDisclosure);
    layout.append(main, properties);

    const status = document.createElement('div');
    status.id = 'ticket-next-action';
    status.className = 'ticket-next-action';

    const summary = document.createElement('section');
    summary.id = 'ticket-status-summary';
    summary.className = 'ticket-status-summary';
    summary.setAttribute('role', 'status');
    summary.setAttribute('aria-atomic', 'true');
    const facts = statusFacts(ticket);
    status.innerHTML = actionMarkup(ticket, facts);
    summary.innerHTML = statusMarkup(facts);
    state.dialog.statusSummarySignature = JSON.stringify(facts);
    const live = document.createElement('section');
    live.id = 'ticket-live-confirmation';
    live.className = 'ticket-status-summary';
    live.innerHTML = liveMarkup(ticket);
    live.hidden = !live.innerHTML;
    const rework = document.createElement('section');
    rework.id = 'ticket-rework-plan';
    rework.className = 'ticket-status-summary rework-plan';
    const plan = reworkPlan(ticket, state.data);
    rework.innerHTML = reworkPlanMarkup(plan);
    rework.hidden = !plan;
    state.dialog.reworkSignature = JSON.stringify(plan);
    const guidance = document.createElement('section');
    guidance.id = 'ticket-guidance';
    guidance.className = 'ticket-status-summary ticket-guidance';
    guidance.innerHTML = guidanceMarkup(ticket, state.data);
    guidance.hidden = !guidance.innerHTML;
    state.dialog.guidanceSignature = guidance.innerHTML;
    const connector = document.createElement('section');
    connector.id = 'ticket-app-connector';
    connector.className = 'ticket-status-summary';
    connector.innerHTML = appConnectorMarkup(ticket, state.data);
    connector.hidden = !connector.innerHTML;
    body.append(summary, connector, guidance, rework, live, status, layout);
    state.dialog.liveSignature = JSON.stringify([ticket.liveConfirmation, ticket.authenticatedPair]);
    const requirements = document.createElement('div');
    requirements.append(
      readText('Description', ticket.requirements),
      readText('Acceptance criteria', ticket.acceptance)
    );
    wrapSection('requirements', requirements, main, ticket, signals, 'Requirements & acceptance criteria');
    const workingCopy = $('#work-copy-heading')?.closest('section');
    if (workingCopy) wrapSection('workcopy', workingCopy, secondaryBody, ticket, signals, 'Working copy & reset');
    const checks = $('.check-screenshots');
    if (checks) main.append(checks);
    const screenshots = $('.ticket-screenshots');
    if (screenshots) wrapSection('screenshots', screenshots, secondaryBody, ticket, signals, 'Screenshots from you');
    if (ticket.baseline) editor.remove();
    else wrapSection('editor', editor, main, ticket, signals, 'Edit ticket details');
    progress.querySelector('.progress-heading h2')?.remove();
    wrapSection(
      'progress',
      progress,
      state.data.runs.some(run => run.ticketId === ticket.id && run.status === 'running') ? main : secondaryBody,
      ticket,
      signals,
      null,
      !state.data.runs.some(run => run.ticketId === ticket.id)
    );
    questions.innerHTML = '<div id="ticket-questions-content"></div>';
    questions.firstElementChild.innerHTML = questionsMarkup(ticket);
    wrapSection(
      'questions',
      questions,
      main,
      ticket,
      signals,
      null,
      !ticket.questions.length && !ticket.notes.length && !ticket.decisionReviews?.length
    );
    main.prepend(questions.closest('[data-ticket-section]'));
    const results = document.createElement('div');
    results.id = 'ticket-results';
    results.innerHTML = resultsMarkup(ticket);
    wrapSection('results', results, main, ticket, signals, 'Latest worker report & evidence', !results.innerHTML);
    history.querySelector('h2')?.remove();
    wrapSection(
      'runs',
      history,
      secondaryBody,
      ticket,
      signals,
      null,
      !state.data.runs.some(run => run.ticketId === ticket.id)
    );
    const propertyBody = propertyDisclosure.querySelector('div');
    propertyBody.innerHTML = propertiesMarkup(ticket);
    const phaseHeading = phases.querySelector('.toolbar');
    if (phaseHeading) {
      const recommendations = phaseHeading.querySelector('[data-action="phase-recommendations"]');
      if (recommendations) phases.insertBefore(recommendations, phaseHeading);
      phaseHeading.remove();
    }
    if (state.data.projects.find(p => p.id === ticket.projectId)?.testProfile?.enabled) {
      const testButton = document.createElement('button');
      testButton.type = 'button';
      testButton.className = 'button';
      testButton.dataset.action = 'run-project-tests';
      testButton.dataset.id = ticket.id;
      testButton.textContent = 'Run automated checks · no AI';
      testButton.disabled = state.data.active;
      phases.prepend(testButton);
    }
    wrapSection('phases', phases, secondaryBody, ticket, signals, 'Phases & run settings');
    wrapSection(
      'dependencies',
      planning,
      secondaryBody,
      ticket,
      signals,
      'Dependencies & assignments',
      !ticket.dependencies.length && !state.data.tickets.some(t => t.dependencies?.includes(ticket.id))
    );
    automation.querySelector('h2')?.remove();
    wrapSection(
      'queue',
      automation,
      secondaryBody,
      ticket,
      signals,
      null,
      !state.data.queue.some(job => job.ticketId === ticket.id) &&
        !ticket.budgetUsd &&
        !state.data.spending?.[ticket.id]?.spentUsd
    );
    const more = document.createElement('details');
    more.className = 'ticket-more';
    more.innerHTML = `<summary>Ticket actions</summary><div class="secondary-control-list"><button type="button" class="text-button" data-action="edit-project" data-id="${ticket.projectId}">Project permissions & context</button><button type="button" class="text-button" data-action="ticket-focus-section" data-id="phases">Phases & run settings</button>${ticket.status === 'done' ? '' : `<button type="button" class="text-button" data-action="guidance-ask" data-id="${ticket.id}">Get guidance on this ticket</button>`}<button type="button" class="text-button" data-action="propose-ticket-change">${ticket.baseline ? 'Propose a change' : 'Add a decision'}</button>${reviseButton(ticket)}<button type="button" class="text-button" data-action="project-knowledge" data-id="${ticket.id}">Shared project context</button><button type="button" class="text-button" data-action="ticket-focus-section" data-id="queue">Manage queue & spending</button><button type="button" class="text-button" data-action="ticket-focus-section" data-id="dependencies">Dependencies & assignments</button></div>`;
    if (deleteButton) more.querySelector('div').append(deleteButton);
    propertyBody.append(more);
    if (ticket.baseline) {
      const baseline = document.createElement('div');
      baseline.innerHTML = [ticket.baseline, ...(ticket.revisionHistory ?? [])]
        .map(
          (revision, index) =>
            `<article class="history-entry"><h3>${index ? 'Previous revision' : 'Original baseline'} · ${revision.revision}</h3><p class="prewrap">${escape(revision.title)}</p><p class="prewrap">${escape(revision.requirements)}</p><p class="prewrap">Acceptance: ${escape(revision.acceptance)}</p><p class="hint">${escape(revision.phases.map(p => p.name).join(' → '))}</p></article>`
        )
        .join('');
      wrapSection('baseline', baseline, secondaryBody, ticket, signals, 'Baseline & revision history');
    }
    main.append(secondary);
    for (const details of document.querySelectorAll('[data-ticket-section]'))
      details.dataset.renderedSignal = details.dataset.signal;
    update(ticket);
    const title = $('#dialog-title');
    title.tabIndex = -1;
    title.focus({ preventScroll: true });
    $('#modal').scrollTop = 0;
  }
  function update(ticket) {
    if (!ticket || state.dialog?.kind !== 'ticket') return;
    const connector = $('#ticket-app-connector');
    if (connector && !connector.contains(document.activeElement)) {
      const markup = appConnectorMarkup(ticket, state.data);
      if (connector.innerHTML !== markup) connector.innerHTML = markup;
      connector.hidden = !markup;
    }
    const signals = ticketSignals(ticket, state.data),
      editing = isEditing();
    const liveSignature = JSON.stringify([ticket.liveConfirmation, ticket.authenticatedPair]);
    if (liveSignature !== state.dialog.liveSignature && !editing) {
      const live = $('#ticket-live-confirmation');
      if (live) {
        live.innerHTML = liveMarkup(ticket);
        live.hidden = !live.innerHTML;
      }
      state.dialog.liveSignature = liveSignature;
    }
    const plan = reworkPlan(ticket, state.data),
      reworkSignature = JSON.stringify(plan);
    if (reworkSignature !== state.dialog.reworkSignature) {
      const rework = $('#ticket-rework-plan');
      if (rework) {
        rework.innerHTML = reworkPlanMarkup(plan);
        rework.hidden = !plan;
      }
      state.dialog.reworkSignature = reworkSignature;
    }
    const guidanceHtml = guidanceMarkup(ticket, state.data);
    if (guidanceHtml !== state.dialog.guidanceSignature) {
      const guidance = $('#ticket-guidance');
      if (guidance) {
        guidance.innerHTML = guidanceHtml;
        guidance.hidden = !guidanceHtml;
      }
      state.dialog.guidanceSignature = guidanceHtml;
    }
    const facts = statusFacts(ticket),
      signature = JSON.stringify(facts);
    if (signature !== state.dialog.statusSummarySignature) {
      const summary = $('#ticket-status-summary');
      if (summary) summary.innerHTML = statusMarkup(facts);
      state.dialog.statusSummarySignature = signature;
    }
    const status = $('#ticket-next-action');
    if (status && !status.contains(document.activeElement))
      status.innerHTML =
        actionMarkup(ticket, facts) +
        (state.dialog.renderedTicketAt !== ticket.updatedAt
          ? '<button class="text-button" type="button" data-action="ticket-refresh-view">Show new updates</button>'
          : '');
    const values = $('#ticket-property-values');
    if (values) {
      const list = values.querySelector('.ticket-property-list');
      if (list) {
        const tmp = document.createElement('div');
        tmp.innerHTML = propertiesMarkup(ticket);
        list.replaceWith(tmp.querySelector('dl'));
      }
    }
    for (const details of document.querySelectorAll('[data-ticket-section]')) {
      const key = details.dataset.ticketSection,
        signal = signals[key] || '';
      const changed = details.dataset.signal !== signal;
      if (changed) {
        details.dataset.signal = signal;
        if (!details.open || editing) details.dataset.newUpdate = 'true';
      }
      if (['progress', 'questions', 'queue', 'runs'].includes(key))
        details.querySelector(':scope > summary').textContent =
          summaryText(key, ticket) + (details.dataset.newUpdate === 'true' ? ' · New update' : '');
      if (key === 'results')
        details.querySelector(':scope > summary').textContent =
          'Latest worker report & evidence' + (details.dataset.newUpdate === 'true' ? ' · New update' : '');
      details.classList.toggle(
        'needs-attention',
        (key === 'questions' && (ticket.questions.some(q => !q.answer) || unresolved(ticket))) ||
          details.dataset.newUpdate === 'true'
      );
      if (key === 'questions' && (ticket.questions.length || ticket.notes.length || ticket.decisionReviews?.length))
        details.hidden = false;
      if (key === 'progress' || key === 'runs') {
        if (state.data.runs.some(run => run.ticketId === ticket.id)) details.hidden = false;
      }
      if (key === 'questions' && details.dataset.renderedSignal !== signal && !editing) {
        $('#ticket-questions-content').innerHTML = questionsMarkup(ticket);
        details.dataset.renderedSignal = signal;
      }
      if (key === 'results' && details.dataset.renderedSignal !== signal && !editing) {
        $('#ticket-results').innerHTML = resultsMarkup(ticket);
        details.hidden = !$('#ticket-results').innerHTML;
        details.dataset.renderedSignal = signal;
      }
      if (details.open && !editing) {
        markSeen(key, ticket, signal);
        delete details.dataset.newUpdate;
      }
    }
    if (latest(ticket)?.status === 'applied') {
      const receipt = $('#decision-review-panel [role="status"]');
      if (receipt) receipt.textContent = decisionReceipt(latest(ticket), state.data);
    }
    const liveHeld = ['awaiting_confirmation', 'artifact_unavailable', 'confirmed'].includes(
      ticket.liveConfirmation?.status
    );
    const executionForm = $('#execute-form');
    if (executionForm) executionForm.hidden = liveHeld;
    const checks = $('[data-action="run-project-tests"]');
    if (checks && liveHeld) checks.disabled = true;
    const execute = $('#execute-form button[type="submit"]');
    if (execute && unresolved(ticket)) execute.disabled = true;
    const manual = $('[data-action="manual-phase"]');
    if (manual && (unresolved(ticket) || liveHeld)) manual.disabled = true;
  }
  document.addEventListener(
    'toggle',
    event => {
      const element = event.target;
      if (!element.matches?.('[data-ticket-section]') || !element.isConnected) return;
      localStorage.setItem(
        `peyton-ticket-layout-v2-${element.dataset.ticketSection}`,
        element.open ? 'open' : 'closed'
      );
      if (element.open) {
        markSeen(element.dataset.ticketSection, { id: element.dataset.ticketId }, element.dataset.signal);
        delete element.dataset.newUpdate;
      }
    },
    true
  );
  async function handleAction(action, key, button = null) {
    if (action === 'authenticated-pair') {
      const ticket = state.data.tickets.find(t => t.id === key && state.dialog?.key === key);
      if (!ticket?.authenticatedPair || !button || button.disabled) return true;
      button.disabled = true;
      button.textContent = 'Building and checking both apps…';
      try {
        const result = await testAuthenticatedPair(ticket, api);
        notify(
          result.passed ? 'Both signed builds refreshed Gmail without a prompt.' : 'Review the signed-in check results.'
        );
      } finally {
        await refresh();
        if (state.dialog?.key === key) ticketDialog(key);
      }
      return true;
    }
    if (action === 'prepare-comparison' || action === 'show-comparison') {
      const ticket = state.data.tickets.find(t => t.id === key && t.id === state.dialog.key);
      if (!ticket || !button) return true;
      const prepare = action === 'prepare-comparison';
      const label = button.textContent;
      button.disabled = true;
      button.textContent = prepare ? 'Building, signing and testing both apps…' : 'Checking signature…';
      try {
        await api('/api/tickets/' + key + '/comparison', {
          expectedUpdatedAt: ticket.updatedAt,
          pairId: ticket.comparison?.id,
          action: prepare ? 'prepare' : 'show',
          index: Number(button.dataset.index)
        });
        if (prepare) {
          await refresh();
          if (state.dialog?.key === key) ticketDialog(key);
          notify('Both signed builds are ready.');
        }
      } finally {
        button.disabled = false;
        button.textContent = label;
      }
      return true;
    }
    if (await connectorUI.handleAction(action, key, button?.dataset?.version)) return true;
    if (action === 'run-project-tests') {
      const run = await api('/api/runs', { type: 'verification', ticketId: key });
      await refresh();
      runDialog(run.id);
      notify('Automated checks started. No model call or paid API spend.');
      return true;
    }
    if (action === 'project-knowledge') {
      const data = await api(`/api/tickets/${key}/project-knowledge`, undefined, 'GET');
      openDialog(
        'project-knowledge',
        key,
        'Shared project context',
        `<p class="hint">Relevant answers, decisions and accepted outputs from this project. The prompt receives at most 10 KB; fuller sources are available to Codex on demand.</p><p>${data.context.items.length} selected sources · ${data.context.omitted} other records omitted from the prompt.</p>${data.context.items.map(item => `<details><summary>${escape(item.ticket)} · ${escape(item.title)}</summary><p class="hint">${escape(item.kind.replaceAll('_', ' '))}${item.assessment ? ` · assessment ${escape(item.assessment)}` : ''}${!item.complete ? ' · excerpt' : ''}</p><p class="prewrap">${escape(item.text)}</p></details>`).join('') || '<p>No shared sources from other tickets yet.</p>'}<div class="actions"><button class="button primary" type="button" data-action="review-project-context" data-id="${key}">Review open questions with this context</button><button class="button" type="button" data-action="ticket" data-id="${key}">Back to ticket</button></div>`
      );
      return true;
    }
    if (action === 'review-project-context') {
      await api(`/api/tickets/${key}/context-review`, {});
      await refresh();
      ticketDialog(key);
      notify('Peyton will check existing questions against shared project knowledge. No execution started.');
      return true;
    }

    if (action === 'guidance-ask') {
      await api(`/api/tickets/${key}/guidance`, {});
      await refresh();
      ticketDialog(key);
      notify('Peyton will diagnose this ticket with one small AI call. Nothing changes until you apply an action.');
      return true;
    }
    if (action === 'guidance-apply' || action === 'guidance-dismiss') {
      const [ticketId, guidanceId, index] = key.split('|');
      if (action === 'guidance-dismiss') {
        await api(`/api/tickets/${ticketId}/guidance/${guidanceId}/dismiss`, {});
        await refresh();
        ticketDialog(ticketId);
        return true;
      }
      const result = await api(`/api/tickets/${ticketId}/guidance/${guidanceId}/apply`, { index: Number(index) });
      await refresh();
      ticketDialog(ticketId);
      notify(
        result.createdTicketIds?.length
          ? `Guidance applied. This ticket was revised and ${result.createdTicketIds.length} new ticket${result.createdTicketIds.length === 1 ? '' : 's'} created. Start them when ready.`
          : 'Guidance applied. Nothing has started; continue from the ticket when ready.'
      );
      return true;
    }
    if (action === 'propose-ticket-change' || action === 'record-observation') {
      if (action === 'record-observation') {
        const ticket = state.data.tickets.find(t => t.id === key && t.id === state.dialog.key);
        const guide = ticket && statusFacts(ticket).guide;
        if (!guide) return true;
        const note = $('#ticket-note');
        if (!note.value && !$('#decision-supersedes-ticket')?.value) {
          const replace = $('#decision-supersedes-ticket')?.closest('details');
          if (replace) replace.hidden = true;
          $('#ticket-compose summary').textContent = 'Record observation';
          $('#note-form label[for="ticket-note"]').textContent = guide.pair
            ? 'Both build numbers and what happened on each'
            : 'Version, steps and actual result';
          if (guide.comparison) {
            const pair = guide.comparison;
            note.value = pair.builds.map((b, i) => b.label + ' — ' + (pair.observation?.results[i] ?? '')).join('\n');
            const field = document.createElement('input');
            field.type = 'hidden';
            field.name = 'comparisonId';
            field.value = pair.id;
            $('#note-form').append(field);
          }
          note.placeholder = guide.pair
            ? 'First build and prompt or result…\nSecond build and prompt or result…\nAnything still untested…'
            : 'What I tried…\nExpected…\nObserved…';
          $('#note-form button[type="submit"]').textContent = 'Save observation & review';
        }
      }
      const section = $('[data-ticket-section="questions"]');
      section.hidden = false;
      section.open = true;
      $('#ticket-compose').open = true;
      $('#ticket-note').focus();
      return true;
    }
    if (action === 'ticket-focus-section') {
      if (key === 'app-connector') {
        $('#ticket-app-connector')?.scrollIntoView({ block: 'nearest' });
        return true;
      }
      if (key === 'live') {
        const live = $('#ticket-live-confirmation');
        live?.scrollIntoView({ block: 'start' });
        $('#live-build')?.focus();
        return true;
      }
      const section = $(`[data-ticket-section="${key}"]`);
      if (!section) return true;
      section.hidden = false;
      for (let parent = section.parentElement; parent; parent = parent.parentElement) {
        if (parent.tagName === 'DETAILS') parent.open = true;
      }
      section.open = true;
      delete section.dataset.newUpdate;
      section.querySelector('summary').focus();
      section.scrollIntoView({ block: 'nearest' });
      return true;
    }
    if (action === 'ticket-refresh-view') {
      const values = [...document.querySelectorAll('#modal textarea')]
        .filter(
          input =>
            input.value !== input.defaultValue &&
            !input.matches('[id^=answer-],[id^=correct-],[id^=clarification-answer-]')
        )
        .map(input => ({ id: input.id, value: input.value }));
      ticketDialog(state.dialog.key);
      for (const value of values) {
        const input = document.getElementById(value.id);
        if (input) {
          input.value = value.value;
          for (let parent = input.parentElement; parent; parent = parent.parentElement)
            if (parent.tagName === 'DETAILS') {
              parent.hidden = false;
              parent.open = true;
            }
        }
      }
      return true;
    }
    if (!['decision-dismiss', 'decision-retry', 'decision-recover'].includes(action)) return false;
    const ticket = state.data.tickets.find(t => t.id === key),
      review = latest(ticket);
    if (action === 'decision-recover') {
      await api(`/api/tickets/${ticket.id}/decision-reviews/${review.id}/recover`, {});
      await refresh();
      ticketDialog(key);
      notify('Saved proposal recovered. Review it before approving; no new model call was made.');
      return true;
    }
    if (action === 'decision-retry') {
      await api(`/api/tickets/${ticket.id}/decision-reviews/${review.id}/retry`, {});
      await refresh();
      ticketDialog(key);
      notify('Fresh decision review queued.');
      return true;
    }
    openDialog(
      'decision-approval',
      key,
      'Dismiss this assessment',
      `<form id="decision-resolution-form" action="/api/tickets/${ticket.id}/decision-reviews/${review.id}/resolve" method="post"><input type="hidden" name="reviewId" value="${review.id}"><input type="hidden" name="resolution" value="dismiss"><p>Your saved answers stay in history. This does not save a permission or start work.</p><div class="field"><label for="decision-feedback">Reason (optional)</label><textarea id="decision-feedback" name="feedback" maxlength="10000"></textarea></div><button class="button primary" type="submit">Dismiss assessment</button></form>`
    );
    return true;
  }
  async function handleSubmit(form, values, dialog) {
    if (await connectorUI.handleSubmit(form, values, dialog)) return true;
    if (form.id === 'ticket-answers-form') {
      const answers = Object.keys(values)
        .filter(k => k.startsWith('answer-'))
        .map(k => ({ questionId: k.slice(7), answer: values[k], expectedAnswer: values[`expected-${k.slice(7)}`] }));
      await api(`/api/tickets/${dialog.key}/answers`, { answers });
      form.dispatchEvent(new Event('saved'));
      await refresh();
      ticketDialog(dialog.key);
      notify('Answers saved together. Peyton will prepare one combined review.');
      return true;
    }
    if (['live-confirmation-form', 'live-reverify-form'].includes(form.id)) {
      await api(`/api/tickets/${dialog.key}/live-confirmation`, values);
      await refresh();
      ticketDialog(dialog.key);
      notify('Saved. Peyton will review your result; no tests were restarted.');
      return true;
    }
    if (form.id === 'decision-resolution-form') {
      const answers = [...form.querySelectorAll('[name^="clarificationAnswer-"]')].map(input => input.value);
      const result = await api(`/api/tickets/${dialog.key}/decision-reviews/${values.reviewId}/resolve`, {
        ...values,
        ...(answers.length ? { clarificationAnswers: answers } : {})
      });
      form.dispatchEvent(new Event('saved'));
      await refresh();
      ticketDialog(dialog.key);
      const review = result.decisionReviews?.find(r => r.id === values.reviewId);
      notify(
        answers.length || values.feedback?.trim()
          ? 'Response saved on the ticket. Peyton is reviewing it.'
          : decisionReceipt(review, state.data)
      );
      return true;
    }
    if (form.id === 'decision-provider-form') {
      const input = { ...values, type: 'decision', allowEdits: false };
      if (await automationUI.handleSubmit({ id: 'decision-form' }, input, dialog)) return true;
      const run = await api('/api/runs', input);
      await refresh();
      runDialog(run.id);
      return true;
    }
    return false;
  }
  return { decorate, decorateDraft, update, handleAction, handleSubmit };
}
