import { inboxControls } from './authenticated-pair.js';
import { recoveryChoice, recoveryResult } from './recovery.js';
import { replanMarkup, advice, questionLabel } from './mission-insights.js';
import { html } from './html.js';

// Mirrors lib/autonomy.mjs (test/autonomy.test.mjs keeps the two in step).
export const autonomyLevels = [
  { id: 'L0', label: 'L0 · Ask', summary: 'Run one phase, then pause for you before the next.', available: true },
  {
    id: 'L1',
    label: 'L1 · Continue',
    summary:
      'Run a started ticket through its phases, checks, repairs and review. Apply routine continuation decisions and reuse exact saved permissions automatically; ask you for genuine choices or additional authority.',
    available: true
  },
  {
    id: 'L2',
    label: 'L2 · Ticket autopilot',
    summary:
      'Tickets that pass Peyton’s own checks and the independent review unblock the tickets that depend on them, and Peyton applies its own low-risk decision reviews. You still accept every ticket.',
    available: true
  },
  {
    id: 'L3',
    label: 'L3 · Project autopilot',
    summary:
      'Run the approved plan on import or Start, within time and token limits. Continue independent work while tickets wait for input.',
    available: true
  },
  {
    id: 'L4',
    label: 'L4 · Outcome autopilot',
    summary:
      'Start an approved plan with limits. Peyton can retry a local failure once in a separate copy, check integration when enabled and prepare a delivery review. You retain permissions, spending approvals and acceptance.',
    available: true
  }
];
export const projectAutonomy = project =>
  autonomyLevels.some(level => level.id === project?.autonomy) ? project.autonomy : 'L1';

/** The autonomy field in the project form. */
export function autonomyField(project) {
  const selected = projectAutonomy(project);
  return html`<div class="field">
      <label for="project-autonomy">Autonomy</label>
      <p class="hint" id="autonomy-help">How much Peyton may do on this project without asking you. You control new permissions, spending limits, scope changes and final acceptance. L4 can run approved read-only account checks.</p>
      <select id="project-autonomy" name="autonomy" aria-describedby="autonomy-help">${autonomyLevels.map(
        level =>
          html`<option value="${level.id}" ${level.id === selected ? 'selected' : ''} ${level.available ? '' : 'disabled'}>${level.label}${level.available ? '' : ' · coming soon'}</option>`
      )}</select>
      <p class="hint" id="autonomy-summary" aria-live="polite">${autonomyLevels.find(l => l.id === selected).summary}</p>
    </div>`;
}

const waitingLabels = {
  owner: 'Needs you',
  technical: 'Technical issue',
  integration: 'Integration',
  external: 'Blocked outside Peyton',
  prerequisite: 'Waiting on a prerequisite'
};

/** Project autopilot status, controls and the last report, shown on an L3 project's board. */
export function autopilotBanner(project, data) {
  if (!['L3', 'L4'].includes(projectAutonomy(project))) return '';
  const outcome = projectAutonomy(project) === 'L4';
  const run = (data.autopilot ?? []).find(item => item.projectId === project.id);
  const running = run?.status === 'running';
  const report = run?.report;
  const verified = report?.tickets.filter(ticket => ticket.verified).length ?? 0;
  const status = running
    ? 'Running'
    : run?.status === 'finished'
      ? run.recovery
        ? 'Local evidence saved · phase pending'
        : run.trial
          ? 'Local evidence saved · ticket still paused'
          : `${verified} of ${report?.tickets.length ?? 0} verified · awaiting your acceptance`
      : run?.status === 'stopped'
        ? `Stopped · ${run.waiting?.length ?? 0} ${run.waiting?.length === 1 ? 'ticket' : 'tickets'} waiting`
        : 'Not started';
  return html`<section class="autopilot-compact" aria-labelledby="autopilot-heading"><div class="toolbar"><div><h2 id="autopilot-heading">${outcome ? 'Outcome autopilot' : 'Project autopilot'}</h2><p class="hint">${status}${running ? ' · ' + run.limits.maxMinutes + ' min · ' + run.limits.maxTokens.toLocaleString() + ' tokens' : ''}</p></div><div class="actions">${!running && ['waiting', 'failed'].includes(run?.stopKind) && html`<button class="button" type="button" data-action="autopilot-disarm" data-id="${project.id}">Disable auto-resume</button>`}${running ? html`<button class="button" type="button" data-action="autopilot-stop" data-id="${project.id}">Stop autopilot</button>` : html`<button class="button" type="button" data-action="mission" data-id="${project.id}">${run ? 'New mission' : 'Start autopilot'}</button>`}</div></div>${run?.status === 'stopped' && html`<p>${run.stopReason?.slice(0, 160)} ${['waiting', 'failed'].includes(run.stopKind) ? 'Check the waiting tickets and auto-resume setting below.' : 'Start a new mission to continue.'}</p>`}${inboxControls(project, data, run)}${recoveryResult(run?.recovery)}${run?.investigations?.map(recoveryResult)}<details><summary>Autopilot details${run?.waiting?.length ? ` · ${run.waiting.length} waiting` : ''}</summary><p class="prewrap">${run?.stopReason || (running ? `Running since ${new Date(run.startedAt).toLocaleString()}. Caps: ${run.limits.maxMinutes} min and ${run.limits.maxTokens.toLocaleString()} tokens.` : 'Start runs open tickets in dependency order within a time and token cap. New permissions, spending gates and final acceptance still wait for you.')}</p>${run?.waiting?.length > 0 && html`<ul>${run.waiting.map(item => html`<li><strong>${item.title}</strong> · ${waitingLabels[item.on] ?? 'Waiting'}: ${item.reason}</li>`)}</ul>`}${report && html`<p>${report.minutes} min · ${report.tokens.toLocaleString()} tokens${report.guidanceTokens ? ' including ' + report.guidanceTokens.toLocaleString() + ' for automatic guidance' : ''}</p>${budgetDetails(report)}<ul>${report.tickets.map(ticket => html`<li>${ticket.title}${ticket.tokens != null ? ' · ' + ticket.tokens.toLocaleString() + ' tokens' : ''} · ${ticket.verified ? 'Verified by Peyton' : ticket.status === 'done' ? 'Accepted' : 'Not verified'}</li>`)}</ul>`}</details></section>`;
}

function budgetDetails({ usage, allocations }) {
  if (!usage) return '';
  return html`<p>${usage.cached.toLocaleString()} cached input · ${usage.uncached.toLocaleString()} other input · ${usage.output.toLocaleString()} output. All count toward the limit.</p><ul>${allocations.map(a => html`<li>${a.stage} · ${a.used.toLocaleString()} of ${a.allowance.toLocaleString()} tokens · ${(a.reviewReserve + a.correctionReserve).toLocaleString()} held for follow-up</li>`)}</ul>`;
}

function recoveryPanel(project, { recoveryReport: r, recovering, busy, rows }) {
  if (!project.integration || project.isolation !== 'ticket') return '';
  return html`<section class="panel"><h4>Project recovery</h4>
 <p class="hint">Checkpoint each copy, retry enabled private sync and check the stable Git version locally. Peyton groups related failures for repair. Owner decisions and manual pauses stay in place.</p>
 <button type="button" class="button" data-action="${recovering ? 'stop-recovery' : 'recover-project'}" data-id="${project.id}" ${busy && !recovering ? 'disabled' : ''}>${recovering ? 'Stop recovery' : 'Reconcile project'}</button>
 ${
   r &&
   html`<p>Last recovery · ${new Date(r.at).toLocaleString()} · ${r.base.main.slice(0, 8)} · ${r.base.copies.length} copies · ${r.base.sync.connected ? (r.base.sync.paused ? 'Sync paused' : r.base.sync.pending.length + ' branches pending') : 'Local Git'}</p>
 <p>${r.build && 'Build ' + r.build + ' · '}${r.passed ? 'Project checks passed' : 'Failed at ' + (r.failedCheck || 'project checks')} · ${r.released.length} holds cleared · ${r.uncovered.length} checks without proof</p>
 ${r.groups.map(g => html`<p><button type="button" class="text-button" data-action="ticket" data-id="${g.ticketId}">${rows.find(t => t.ticketId === g.ticketId)?.title || 'Open repair'}</button> · ${g.caseIds.length} checks · ${g.members.length} linked tickets · ${g.related?.length ?? 0} other copies share files</p>`)}
 ${r.checks?.length > 0 && html`<details><summary>Regression checks</summary>${r.checks.map(c => html`<p><strong>${c.title}</strong> · ${c.status}<br>${c.detail}</p>`)}</details>`}
 <details><summary>Evidence by ticket</summary>${r.records.map(t => html`<p>${rows.find(x => x.ticketId === t.ticketId)?.title || 'Archived ticket'} · ${t.supported}/${t.total} criteria supported ${t.manual ? '· Manually paused' : r.released.includes(t.ticketId) ? '· Technical hold cleared' : ''}</p>`)}</details>`
 }</section>`;
}

export function missionForm(project, data, readiness) {
  const previous = data.autopilot.find(m => m.projectId === project.id);
  const { rows, paused, busy } = readiness;
  const labels = {
    ready: 'Ready',
    recovery: 'Local checks',
    owner: 'Needs you',
    waiting: 'Waiting',
    held: 'Held',
    review: 'For review'
  };
  const count = status => rows.filter(row => row.status === status).length;
  const trials = rows.filter(row => row.evidenceOnly);
  const choices = rows.filter(
    row =>
      row.reviewOnly ||
      row.ownerOnly ||
      row.preflightOnly ||
      row.resumeEligible ||
      ['ready', 'recovery'].includes(row.status)
  );
  const plan = JSON.stringify(readiness.plan);
  const outcome = project.autonomy === 'L4';
  return html`<form data-home="mission">
    <input type="hidden" name="plan" value="${plan}">
    <h2>${project.context?.goals || project.brief || project.name}</h2>
    ${project.context?.constraints && html`<p>${project.context.constraints}</p>`}
    <h3>Mission readiness</h3>${outcome && recoveryPanel(project, readiness)}
    ${outcome && data.inboxPolicies?.some(p => p.projectId === project.id && p.enabled) && html`<p>Automatic Gmail testing is on for registered copies in regular L4 missions. The signed app previews up to six real emails read-only and tests two HTML messages per build. Single local checks and repair trials stay offline.</p>`}
    ${outcome && recoveryChoice(readiness.investigations?.[0])}
    ${
      previous?.history?.length > 0 &&
      html`<details><summary>Earlier missions</summary><ol>${previous.history
        .slice()
        .reverse()
        .map(
          m =>
            html`<li>${new Date(m.startedAt).toLocaleString()} · ${m.level} · ${m.status} · ${m.ticketIds.length} tickets · ${m.runs} runs · ${m.tokens.toLocaleString()} tokens<br>${m.reason}</li>`
        )}</ol></details>`
    }
    <p>${count('ready')} ready · ${count('recovery')} local checks · ${count('owner')} need you · ${count('waiting') + count('held')} waiting · ${count('review')} for review</p>
    ${(paused || busy) && html`<p role="status">${paused ? 'Dispatch is paused.' : 'A run is active.'} ${outcome ? 'Reopen this plan when dispatch is idle and unpaused.' : ''}</p>`}
    <details><summary>Review ${rows.length} open tickets and checks</summary><ul>${rows.map(row => html`<li><strong>${row.title}</strong> · ${labels[row.status]}<br>${row.reason} <span class="hint">${row.verification}</span>${row.decisions?.map(g => html`<p>${questionLabel(g.question)}</p>${advice(g)}`)}${replanMarkup(row.replan)}</li>`)}</ul></details>
    ${outcome && choices.length > 0 && html`<details><summary>Run selected tickets only</summary><p class="hint">Only selected tickets can be edited. Candidate builds can include verified prerequisite copies as read-only inputs. Leave all unchecked for the usual scope. A selected repair can resume worker phases. Full and selected missions reuse matching saved defaults in isolated copies. Approval and evidence holds remain paused.</p>${choices.map(row => html`<label><input type="checkbox" name="selected" value="${JSON.stringify({ ticketId: row.ticketId, queueVersion: row.queueVersion, resumeHeld: Boolean(row.resumeEligible), ownerOnly: Boolean(row.ownerOnly), replanKey: row.replan?.key })}">${row.investigation ? 'Resume local implementation · ' : row.reconciliation?.kind === 'historical' ? (row.resumeEligible ? 'Resume for saved checks only · ' : 'Recheck saved evidence · ') : row.reviewOnly ? 'Check copy · ' : row.ownerOnly ? 'Check saved answers · ' : row.replan?.key ? 'Replan & retry · ' : row.recordings?.length ? 'Review recordings · ' : row.preflightOnly ? 'Check eligibility only · ' : row.resumeEligible ? 'Resume hold · ' : ''}${row.title}</label>`)}</details>`}
    ${rows.some(r => r.correction?.resume?.verifyOnly) && html`<p class="hint">To verify a saved draft, select its ticket alone and enable local testing. Only the independent review uses subscription tokens. Peyton skips the editor and keeps the original build until the signed retest passes.</p>`}
    ${rows.some(r => r.correction && !r.correction.resume?.verifyOnly) && html`<p class="hint">Select the ticket alone and enable local testing. The same budget covers implementation, local checks and independent review for up to 20 minutes. Peyton can address one set of review findings and keep correcting local checks while more checks pass or fewer failures remain. Repeated failures or lost coverage stop recovery. No live account access.</p>`}
    ${rows.some(r => r.reconciliation && !r.verificationOnly) && html`<label><input type="checkbox" name="reviewCopy">Include one subscription review of the reconciled changes</label><p class="hint">Select the ticket on its own and enable local testing below. The reviewer receives the ticket, source diff and check results. No implementation worker, mailbox access or acceptance. Limited to 10 minutes or 200,000 tokens within the mission budget.</p>`}
    ${outcome && project.isolation === 'ticket' && project.integration && project.testProfile?.enabled && !project.testProfile.browser?.url && choices.length > 0 && html`<label><input type="checkbox" name="offlineRecovery">Test one selected ticket locally. Use subscription workers only and skip signed-in checks for this mission. Your saved permissions stay unchanged.</label>`}
    ${outcome && project.isolation === 'ticket' && choices.some(r => r.ownerOnly || r.recordings?.length) && html`<label><input type="checkbox" name="decisionsOnly"> Resolve selected decisions locally</label><p class="hint">Select only questions or saved recordings. Apply saved display preferences and verify recordings. Leave reviews paused for assessment without calling a model or rebuilding.</p>`}
    ${outcome && project.isolation === 'ticket' && choices.length > 1 && html`<label><input type="checkbox" name="localRepair"> Check test expectations, repair fixture IDs and link functions locally</label><p class="hint">Check Python and Swift references together on disposable copies. No model call unless enabled below.</p><label><input type="checkbox" name="modelRepair"> Include local repair and try one model-assisted conflict repair for selected tickets</label><p class="hint">Sends disputed code, including eligible whole function bodies and linked callers, nearby lines, formatting check categories and acceptance criteria to the assigned subscription model. A draft stays local. Held drafts get syntax checks by default. Eligible groups still need integration tests. No changes are applied.</p>${previous?.conflictRepair?.draft && project.testProfile?.enabled && html`<input type="hidden" name="draftKey" value="${previous.conflictRepair.draft}"><label>Previous held draft<select name="heldMode"><option value="">Off</option><option value="test">Verify offline</option>${project.testProfile.native?.executable && html`<option value="build">Verify and build a desktop preview</option>`}</select></label><p class="hint">Select the same held tickets. Run the configured offline tests. Model repair allows one correction and retest. All holds stay in place.</p>${project.testProfile.native?.executable && html`<p class="hint">Desktop preview runs the build script and offline demo in a sandbox. Peyton keeps screenshots and, when permitted, a silent recording of this app’s windows. No installation or ticket approvals.</p>`}`}`}
    ${trials.length > 0 && html`<label>Mission scope<select name="trial"><option value="">All open tickets</option>${trials.map(row => html`<option value="${JSON.stringify({ evidenceTicketId: row.ticketId, queueVersion: row.queueVersion })}">Local check only · ${row.title}</option>`)}</select></label><p class="hint">A local check runs the approved verification profile once in the ticket copy. It leaves the queue paused and starts no AI workers.</p>`}
    ${outcome && project.integration && project.isolation === 'ticket' && html`<p>Full missions send eligible changes that pass integration through missing checks and independent review. Peyton can repair findings and start dependent work. You still decide what to accept.</p>`}
    <p>${outcome ? 'Peyton runs the agreed phases, checks and review, with one extra repair per eligible ticket in a separate copy.' : 'Peyton runs open phases in dependency order.'}</p>
    <p class="hint">${project.isolation === 'ticket' ? 'Separate copies' : 'Shared folder'} · ${project.folderAccess?.mode === 'read-write' ? 'Read and write' : 'Read only'}${outcome && project.integration ? ' · Automatic checks for eligible copies and the project build when configured.' : ''}</p>
    <div class="mission-limits"><label>Minutes<input required name="maxMinutes" type="number" min="1" max="1440" value="${previous?.limits.maxMinutes ?? 240}"></label>
    <label>Tokens<input required name="maxTokens" type="number" min="1000" value="${previous?.limits.maxTokens ?? 30000000}"></label>
    ${outcome && html`<label>Tokens per ticket<input required name="ticketTokens" type="number" min="1000" value="${previous?.limits.ticketTokens ?? 250000}"></label>`}</div>
    <label><input type="checkbox" name="localWorkers" ${previous?.limits.localWorkers ? 'checked' : ''}>Withhold external project permissions from workers for this mission</label>
    <label><input type="checkbox" name="subscriptionOnly" ${previous?.limits.subscriptionOnly ? 'checked' : ''}>Use subscription workers only, including reviews and guidance</label>
    ${outcome && previous?.status === 'stopped' && previous.level === 'L4' && previous.limits?.ticketTokens ? html`<label><input type="checkbox" name="continueFrom" value="${previous.runId}">Continue the previous budget using its original deadline and remaining tokens. Leave unchecked to authorise a new budget.</label>` : ''}
    <p class="hint">L4 builds reserve tokens for independent review based on the remaining budget and recent review costs. The smaller remaining allowance applies. Local subscription workers stop when reported usage reaches it. Delayed or unavailable counters can cause overruns. L4 holds an unaffordable repeat. An offline repair can use a smaller budget when a fresh replay confirms fewer failures. It keeps at least 40% for review and follow-up. Cached input counts toward the limit. Waiting counts toward time. Paid phases still need approval under your spending controls. Only you accept work.</p>
    <div class="form-footer"><button type="button" class="button" data-action="close">Cancel</button><button type="submit" class="button primary" ${!rows.length || (outcome && (paused || busy)) ? 'disabled' : ''}>Start ${project.autonomy} mission</button></div>
  </form>`;
}
