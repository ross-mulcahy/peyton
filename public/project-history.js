import { reviewSummary } from './roadmap.js';
import { displaySummary } from './approve-examples.js';
import { customerTasks } from './customer-examples.js';
import { html } from './html.js';
import { runOutcome } from './ui-state.js';

const categories = {
  plan: 'Goals and plans',
  decision: 'Decisions',
  ticket: 'Ticket progress',
  work: 'Work attempts',
  check: 'Checks and reviews',
  delivery: 'Delivery and recovery'
};
const labels = {
  inbox: 'In the inbox',
  ready: 'Ready to start',
  in_progress: 'In progress',
  review: 'Ready for review',
  done: 'Accepted',
  queued: 'Waiting to start',
  building: 'Building',
  planning: 'Planning',
  awaiting_examples: 'Waiting for example approval',
  awaiting_display: 'Waiting for display approval',
  held: 'On hold',
  withdrawn: 'Withdrawn',
  delivered: 'Verified',
  awaiting_approval: 'Waiting for approval',
  rolled_back: 'Previous release restored',
  suspect: 'Rechecking a possible problem',
  unavailable: 'Check unavailable',
  healthy: 'Healthy'
};
const label = value => (Object.hasOwn(labels, value) ? labels[value] : String(value ?? '').replaceAll('_', ' '));
const stamp = value => Date.parse(value) || 0;
const when = at => (stamp(at) ? new Date(at).toLocaleString() : 'Time not recorded');
const active = record => record && !record.deletedAt;
const button = (action, id, text) =>
  html`<button type="button" class="text-button" data-action="${action}" data-id="${id}">${text}</button>`;
const code = t => 'PT-' + t.id.slice(0, 5).toUpperCase();

// Project and ticket membership are checked before joining any evidence.
// A worker explanation stays a report, never a permission or an approval.
export function projectHistory(data, workspace, id) {
  const project = data.projects.find(p => active(p) && p.workspace === workspace && p.id === id);
  if (!project) return null;
  const belongs = r => active(r) && r.projectId === id && (!r.workspace || r.workspace === workspace);
  const tickets = data.tickets.filter(t => belongs(t) && t.workspace === workspace);
  const byId = new Map(tickets.map(t => [t.id, t]));
  const runs = data.runs.filter(r => belongs(r) && (!r.ticketId || byId.has(r.ticketId)));
  const byRun = new Map(runs.map(r => [r.id, r]));
  const entries = [];
  function add(kind, at, title, detail = '', ticket = null, runId = null, related = []) {
    const run = byRun.get(runId);
    entries.push({
      kind,
      at,
      title,
      detail,
      ticket,
      run: run && (!ticket || run.ticketId === ticket.id) ? run : null,
      related: Array.isArray(related) ? related.map(k => byId.get(k)).filter(Boolean) : []
    });
  }
  const site = data.projectSites?.find(belongs);
  for (const entry of site?.databaseRecoveries ?? [])
    add(
      'delivery',
      entry.at,
      'App database restored',
      'Peyton preserved the damaged file and restored the verified copy from ' + when(entry.snapshotAt) + '.'
    );
  const goals = (data.objectives ?? []).filter(belongs);
  for (const event of site?.restoreHistory ?? []) {
    if (event.retained || event.dismissed) {
      add(
        'delivery',
        event.at,
        event.retained ? 'Extra recovery copy kept' : 'Extra recovery copy deleted',
        (event.retained ? 'After the repair Peyton kept the saves from ' : 'You removed the extra copy from ') +
          when(event.snapshotAt) +
          ' · Failed version ' +
          event.failed.slice(0, 8),
        null,
        goals.find(goal => goal.release === (event.repair ?? event.release))?.runId
      );
      continue;
    }
    add(
      'delivery',
      event.at,
      event.dataOnly
        ? event.undo
          ? 'Data restore undone'
          : 'Saved data restored'
        : event.undo
          ? 'App restore undone'
          : 'Previous app and data restored',
      (event.repair ? 'Restored the extra copy from ' : 'Restored the saved copy from ') +
        when(event.snapshotAt) +
        ' · ' +
        (event.dataOnly ? 'Kept version ' : event.from.slice(0, 8) + ' → ') +
        event.release.slice(0, 8),
      null,
      goals.find(goal => goal.release === event.release)?.runId
    );
  }
  const mission = data.autopilot?.find(belongs);
  const jobs = (data.queue ?? []).filter(j => belongs(j) && byId.has(j.ticketId));
  if (project.brief) add('plan', project.updatedAt ?? project.createdAt, 'Current project brief', project.brief);
  const replaced = new Set(project.decisions?.map(d => d.supersedes).filter(Boolean));
  for (const d of project.decisions ?? [])
    add(
      'decision',
      d.createdAt,
      replaced.has(d.id) ? 'Earlier project decision · replaced' : 'Project decision',
      [d.text, d.rationale && 'Why — ' + d.rationale].filter(Boolean).join('\n')
    );
  for (const g of goals) {
    for (const decision of [...(g.displayDecisions ?? []), ...(g.displayReview ? [g.displayReview] : [])]) {
      add(
        'decision',
        decision.askedAt,
        'Peyton requested a display check',
        displaySummary(decision),
        null,
        g.runId,
        g.ticketIds
      );
      if (decision.approvedAt || decision.declinedAt || decision.expiredAt)
        add(
          'decision',
          decision.approvedAt ?? decision.declinedAt ?? decision.expiredAt,
          decision.declinedAt
            ? 'Customer declined the display change and kept the current version'
            : decision.expiredAt
              ? 'Display comparison expired and Peyton requested a new check'
              : 'Customer approved the display change',
          displaySummary(decision),
          null,
          g.runId,
          g.ticketIds
        );
    }
    if (g.examplesApprovedAt)
      add(
        'decision',
        g.examplesApprovedAt,
        'Customer approved the examples',
        [
          g.brief,
          ...(g.moduleExamples ?? customerTasks(g)).map(
            item => item.task + ' — ' + (item.steps?.at(-1).value ?? (item.expected || item.throws))
          )
        ].join('\n'),
        null,
        g.runId,
        g.ticketIds
      );
    if (g.exampleChange) {
      const { original, replacement, approvedAt } = g.exampleChange;
      add(
        'decision',
        approvedAt,
        replacement ? 'Customer approved a new expected result' : 'Customer approved retiring an example',
        [
          original.task,
          'Previous result · ' + original.steps.at(-1).value,
          replacement && 'New result · ' + replacement.steps.at(-1).value,
          g.brief
        ]
          .filter(Boolean)
          .join('\n'),
        null,
        g.runId,
        g.ticketIds
      );
    }
    for (const entry of g.readinessRetries ?? [])
      add('check', entry.at, 'Planning connection retry scheduled', 'No planning work was repeated.');
    for (const review of g.roadmapReviews ?? [])
      add('decision', review.at, 'Weekly results review', reviewSummary(review), null, review.runId);
    if (g.ownership) {
      for (const event of g.ownershipEvents ?? []) {
        if (event.action === 'weekly')
          add(
            'decision',
            event.at,
            event.renew ? 'Weekly results reviews enabled' : 'Weekly improvements enabled',
            'One private improvement per week at most, using the existing subscription until stopped.'
          );
        if (event.action === 'stop')
          add('decision', event.at, 'Future improvements stopped', 'No further suggestions will start automatically.');
      }
      if (g.ownership.parent || g.ownership.previousShortCycle || g.ownership.remaining !== undefined)
        add(
          'decision',
          g.createdAt,
          g.ownership.parent ? 'Peyton selected an improvement' : 'Automatic improvements enabled',
          g.ownership.parent
            ? 'After ' + g.ownership.healthyChecks + ' successful checks. ' + g.brief
            : 'Up to two improvements in seven days using the existing subscription.',
          null,
          g.runId,
          g.ticketIds
        );
      if (g.ownership.stoppedAt && !g.ownershipEvents?.some(event => event.at === g.ownership.stoppedAt))
        add(
          'decision',
          g.ownership.stoppedAt,
          'Future improvements stopped',
          'No further suggestions will start automatically.'
        );
    }
    if (g.product) {
      for (const task of customerTasks(g).slice(1)) {
        add('plan', g.createdAt, 'Additional customer test', task.task, null, g.runId, g.ticketIds);
        if (g.verifiedAt)
          add(
            'check',
            g.verifiedAt,
            'Additional test passed on phone and desktop',
            task.task,
            null,
            g.runId,
            g.ticketIds
          );
      }
      add('plan', g.createdAt, 'Planned customer test', g.product.outcome.task, null, g.runId, g.ticketIds);
      if (g.verifiedAt)
        add(
          'check',
          g.verifiedAt,
          'Customer test passed on phone and desktop',
          g.product.outcome.task,
          null,
          g.runId,
          g.ticketIds
        );
      for (const d of g.dismissedIdeas ?? [])
        add('decision', d.at, 'Improvement dismissed', g.product.ideas[d.index]?.change, null, g.runId, g.ticketIds);
    }
    if (g.ideaIndex != null && !g.ownership?.parent)
      add('decision', g.createdAt, 'Suggested improvement started', g.brief, null, g.runId, g.ticketIds);
    if (g.acceptedAt)
      add('decision', g.acceptedAt, 'Customer accepted this result', g.brief, null, g.runId, g.ticketIds);
    if (g.verifiedAt)
      add(
        'check',
        g.verifiedAt,
        'Peyton verified the delivery',
        g.proof?.length + ' tickets matched their checks and independent reviews.',
        null,
        g.runId,
        g.ticketIds
      );
    const original = goals.find(other => other.id === g.feedbackFor);
    if (original)
      add(
        'decision',
        g.createdAt,
        'Feedback on a previous delivery',
        g.brief,
        null,
        original.runId,
        original.ticketIds
      );
    add(
      'plan',
      g.createdAt,
      g.repairOf ? 'Repair requested' : g.feedbackFor ? 'Feedback queued' : 'Goal submitted',
      g.brief,
      null,
      g.runId,
      g.ticketIds
    );
    for (const step of g.statusHistory ?? [])
      add(
        'delivery',
        step.at,
        'Goal · ' + label(step.status),
        [g.brief, step.reason].filter(Boolean).join('\n'),
        null,
        step.runId,
        g.ticketIds
      );
    add(
      'delivery',
      g.updatedAt,
      'Goal · ' + label(g.status),
      [g.brief, g.reason, g.release && 'Release ' + g.release].filter(Boolean).join('\n'),
      null,
      g.runId,
      g.ticketIds
    );
  }
  for (const t of tickets) {
    add(
      'ticket',
      t.createdAt,
      'Ticket created',
      t.dependencies?.length ? 'Current dependencies are linked below.' : '',
      t,
      null,
      t.dependencies
    );
    for (const rev of t.revisionHistory ?? [])
      add(
        'ticket',
        rev.at,
        'Previous ticket version ' + rev.revision,
        [rev.title, rev.requirements, rev.acceptance].filter(Boolean).join('\n'),
        t,
        rev.sourceRunId,
        rev.dependencies ?? []
      );
    for (const plan of t.replans ?? [])
      add('decision', plan.at, 'Peyton revised the approach', plan.detail, t, plan.sourceRunId);
    for (const step of t.statusHistory ?? [])
      add('ticket', step.at, 'Ticket · ' + label(step.status), step.reason, t, step.runId);
    add('ticket', t.updatedAt, 'Current ticket · ' + label(t.status), t.condition ? label(t.condition) : '', t);
    const old = new Set(t.notes?.map(n => n.supersedes).filter(Boolean));
    for (const n of t.notes ?? [])
      add(
        'decision',
        n.createdAt,
        old.has(n.id) ? 'Earlier note · replaced' : n.source === 'review' ? 'Review feedback' : 'Ticket note',
        n.text,
        t,
        n.runId
      );
    for (const q of t.questions ?? []) {
      add('decision', q.createdAt, 'Question raised', q.question, t, q.runId);
      if (q.answer)
        add(
          'decision',
          q.answeredAt,
          'Answer recorded' + (q.answerOrigin ? ' · ' + label(q.answerOrigin) : ''),
          [q.question, q.answer].join('\n'),
          t,
          q.runId
        );
    }
    for (const entry of t.changeLog ?? []) {
      if (entry.previousText)
        add(
          'decision',
          entry.at,
          'Answer corrected',
          'Previously — ' + entry.previousText + '\nUpdated — ' + entry.text,
          t
        );
      else if (entry.kind === 'decision' && !entry.noteId)
        add('decision', entry.at, 'Decision recorded', entry.text, t, entry.runId);
      else if (!['answer', 'decision'].includes(entry.kind))
        add('ticket', entry.at, 'Ticket updated · ' + label(entry.kind), entry.text, t);
    }
    for (const review of t.decisionReviews ?? []) {
      const who = review.appliedBy === 'peyton' ? ' by Peyton' : '';
      add(
        'decision',
        review.resolvedAt ?? review.createdAt,
        'Decision · ' + label(review.status) + who,
        [review.proposal?.summary, review.feedback].filter(Boolean).join('\n'),
        t,
        review.runId
      );
    }
    for (const review of t.reviews ?? [])
      add(
        'decision',
        review.at,
        review.decision === 'accept' ? 'Delivery accepted' : 'Changes requested',
        review.feedback,
        t
      );
    if (t.workCopy?.appliedAt) add('delivery', t.workCopy.appliedAt, 'Changes applied to original', '', t);
  }
  for (const job of jobs) {
    const t = byId.get(job.ticketId);
    for (const entry of job.readinessRetries ?? [])
      add('check', entry.at, 'Connection retry scheduled', 'No worker had started. Peyton kept the existing files.', t);
    if (job.customerCorrection)
      add(
        'check',
        job.customerCorrection.at,
        'Additional repair scheduled',
        'The previous example passed and revealed a different customer problem.',
        t,
        job.customerCorrection.checksRunId
      );
    if (job.reviewRetry)
      add(
        'check',
        job.reviewRetry.at,
        'Independent review rescheduled',
        'The connection was interrupted. Peyton kept the checked build.',
        t,
        job.reviewRetry.runId
      );
    for (const step of job.statusHistory ?? [])
      add('ticket', step.at, 'Queue · ' + label(step.status), step.reason, t, step.runId);
    add('ticket', job.updatedAt ?? job.createdAt, 'Queue · ' + label(job.status), job.reason, t, job.activeRunId);
  }
  for (const r of runs) {
    const t = byId.get(r.ticketId),
      at = r.endedAt ?? r.startedAt;
    const kind =
      r.type === 'scope'
        ? 'plan'
        : ['review', 'verification'].includes(r.type)
          ? 'check'
          : r.type === 'decision'
            ? 'decision'
            : 'work';
    const verdict = r.review?.verdict;
    const outcome =
      r.status === 'succeeded' && r.type === 'review' && verdict === 'incomplete'
        ? 'Review incomplete'
        : r.status === 'succeeded' && r.featureRoadmap
          ? 'Roadmap review completed'
          : r.status === 'succeeded' && r.type === 'scope' && r.imported
            ? 'Plan put into action'
            : runOutcome(r);
    add(
      kind,
      at,
      outcome,
      [r.phaseName, r.review?.summary || r.result?.summary, r.error, r.planHold].filter(Boolean).join('\n'),
      t,
      r.id,
      r.importedTicketIds
    );
    if (r.type === 'review' && r.hostEvidence?.workerTestReport)
      add(
        'check',
        at,
        'Test report shared with the reviewer',
        'Peyton matched the reported test to a recorded successful run and independently checked the same files.',
        t,
        r.id
      );
    if (r.rejectedCommands && r.outputRetry?.at)
      add(
        'check',
        r.outputRetry.at,
        'New test evidence requested',
        'The first report did not match the recorded commands. Peyton requested a fresh test before continuing.',
        t,
        r.id
      );
    for (const check of r.report?.checks ?? [])
      for (const attempt of Array.isArray(check.recovery) ? check.recovery : [])
        add(
          'check',
          attempt.at,
          'Test browser restarted',
          'Peyton retried the browser without changing the app.',
          t,
          r.id
        );
    if (Array.isArray(r.result?.internalTasks))
      add('decision', at, 'Technical work kept with Peyton', r.result.internalTasks.join('\n'), t, r.id);
    if (Array.isArray(r.result?.deliveryDecisions))
      for (const d of r.result.deliveryDecisions) {
        if (d?.choice && d?.reason)
          add('decision', at, 'Worker decision · ' + outcome, d.choice + '\nWhy — ' + d.reason, t, r.id);
      }
  }
  for (const plan of mission?.progress?.replans ?? []) {
    const ticket = byId.get(plan.id);
    if (ticket)
      add(
        'decision',
        plan.at,
        'Repair plan · ' + label(plan.stage),
        plan.trigger === 'review' ? 'Independent review requested changes.' : 'A check failed.',
        ticket,
        plan.runId
      );
  }
  for (const change of mission?.restructures ?? []) {
    const prep = byId.get(change.prepId),
      integration = byId.get(change.integrationId);
    if (prep && integration)
      add(
        'decision',
        prep.createdAt,
        'Peyton split preparation and integration',
        change.reason === 'recovery'
          ? 'Check for regressions after repeated failures.'
          : change.reason === 'large'
            ? 'Break up a large change.'
            : 'Deliver a roadmap feature in stages.',
        prep,
        null,
        [integration.id]
      );
  }
  for (const item of mission?.delivery?.receipts ?? []) {
    const ticket = byId.get(item.ticketId);
    if (ticket)
      add(
        'check',
        mission.delivery.at,
        'Checks included in the delivered build',
        item.tests != null ? item.tests + ' tests passed' : '',
        ticket,
        item.checksRunId
      );
  }
  for (const event of site?.healthHistory ?? [])
    add(
      'delivery',
      event.at,
      event.recovery === 'reconnected' && event.status === 'healthy'
        ? 'Private connection restored and checked'
        : 'Private app · ' + label(event.status),
      [event.reason, event.release && 'Release ' + event.release].filter(Boolean).join('\n')
    );
  const receipt = data.deliveries?.find(belongs);
  if (receipt) add('delivery', receipt.at, 'Project check', receipt.message);
  if (mission?.delivery)
    add(
      'delivery',
      mission.delivery.at ?? mission.finishedAt,
      'Build delivered',
      [
        mission.delivery.tests?.count != null && mission.delivery.tests.count + ' tests passed',
        mission.delivery.team &&
          (mission.delivery.team.sharedTextChecks
            ? 'A mobile viewer saw an editor’s change'
            : mission.delivery.team.writes
              ? 'Shared save checked across accounts'
              : 'Team permissions checked with sample data'),
        mission.delivery.hash
      ]
        .filter(Boolean)
        .join('\n'),
      null,
      mission.runId,
      mission.ticketIds
    );
  if (mission?.stopReason)
    add('delivery', mission.stoppedAt ?? mission.updatedAt, 'Work stopped', mission.stopReason, null, mission.runId);
  if (mission?.cloud?.status)
    add(
      'delivery',
      mission.cloud.at ?? mission.updatedAt,
      'Public release · ' + label(mission.cloud.status),
      mission.cloud.reason
    );
  const running = runs.filter(r => r.status === 'running');
  const held =
    goals.some(g => g.status === 'held') ||
    jobs.some(j => ['paused', 'awaiting_approval', 'blocked'].includes(j.status));
  const status = mission?.packaging
    ? 'Checking final build'
    : running.length
      ? 'Work in progress'
      : held
        ? 'Some work is on hold'
        : mission?.status === 'running'
          ? data.queueSettings?.paused
            ? 'Queue paused'
            : 'Working through the plan'
          : data.queueSettings?.paused && jobs.some(j => j.status === 'queued')
            ? 'Queue paused'
            : goals.some(g => ['planning', 'building', 'queued'].includes(g.status)) ||
                jobs.some(j => j.status === 'queued')
              ? 'Work scheduled'
              : tickets.some(t => t.status === 'review')
                ? 'Ready for review'
                : tickets.length && tickets.every(t => t.status === 'done')
                  ? 'All current tickets accepted'
                  : 'No work running';
  return {
    project,
    tickets,
    site,
    running,
    status,
    verified: mission?.progress?.counts?.verified,
    entries: entries.reverse().sort((a, b) => stamp(b.at) - stamp(a.at))
  };
}

export function createProjectHistory({ state, renderApp }) {
  let kind = '',
    ticket = '',
    limit = 40;
  function view() {
    const model = projectHistory(state.data, state.workspace, state.projectId);
    if (!model) return html`<h1 id="page-title" tabindex="-1">Project unavailable</h1>`;
    const { project, tickets, site, running, status, verified, entries } = model;
    if (ticket && !tickets.some(t => t.id === ticket)) ticket = '';
    const selected = entries.filter(
      e => (!kind || kind === e.kind) && (!ticket || e.ticket?.id === ticket || e.related.some(t => t.id === ticket))
    );
    const accepted = tickets.filter(t => t.status === 'done').length;
    const link = t => button('ticket', t.id, code(t) + ' · ' + t.title);
    return html`<section class="project-history">
   <div class="page-heading"><div><h1 id="page-title" tabindex="-1">Project history</h1><p>${project.name} · ${status}</p></div><div class="actions">${button('project', project.id, 'Open board')}${button('delivery', project.id, 'Delivery review')}</div></div>
   <div class="panel">
   <strong>${accepted} of ${tickets.length} tickets accepted</strong>
   ${tickets.length > 0 && html`<progress value="${accepted}" max="${tickets.length}" aria-label="Accepted tickets"></progress>`}
   <p>${verified != null && html`${verified} verified · `}${tickets.filter(t => t.status === 'review').length} in review · ${running.length} running${site && html` · Private app · ${site.stopped ? 'Stopped' : label(site.status)}`}</p>
   ${running.map(r => html`<p>${button('run', r.id, 'Follow ' + (r.phaseName || r.type))}</p>`)}
   </div>
   <div class="history-filters">
    <label>Activity<select data-trace="kind"><option value="">All activity</option>${Object.entries(categories).map(([k, v]) => html`<option value="${k}" ${k === kind && 'selected'}>${v}</option>`)}</select></label>
    <label>Ticket<select data-trace="ticket"><option value="">All tickets</option>${tickets.map(t => html`<option value="${t.id}" ${ticket === t.id && 'selected'}>${code(t)} · ${t.title}</option>`)}</select></label>
    <button class="text-button" type="button" data-action="trace-reset">Clear filters</button>
   </div>
   <p class="hint">${selected.length} saved entries · Newest first. Status entries show the last time recorded in each state. Worker reports are not approvals. Older work may lack reasons.</p>
   <ol class="row-list">${selected.slice(0, limit).map(
     e => html`<li class="list-row"><div>
     <p class="hint">${when(e.at)} · ${categories[e.kind]}</p><strong>${e.title}</strong>
     ${e.detail && html`<p class="prewrap">${e.detail}</p>`}
     <div class="actions">${e.ticket && link(e.ticket)}${e.run && button('run', e.run.id, 'View run and evidence')}</div>
     ${e.related.length > 0 && html`<details><summary>Linked tickets (${e.related.length})</summary>${e.related.map(t => html`<p>${link(t)}</p>`)}</details>`}
   </div></li>`
   )}</ol>
   ${!selected.length && html`<p>No saved entries match this view.</p>`}
   ${selected.length > limit && html`<button type="button" class="button" data-action="trace-more">Show more activity</button>`}
   </section>`;
  }
  function change(field) {
    if (state.view !== 'project-history' || !['kind', 'ticket'].includes(field.dataset.trace)) return false;
    if (field.dataset.trace === 'kind') kind = field.value;
    else ticket = field.value;
    limit = 40;
    renderApp();
    document.querySelector('[data-trace="' + field.dataset.trace + '"]')?.focus({ preventScroll: true });
    return true;
  }
  function handle(action, key) {
    if (action === 'project-history') {
      if (!state.data.projects.some(p => active(p) && p.id === key && p.workspace === state.workspace)) return true;
      state.projectId = key;
      state.view = 'project-history';
    } else if (state.view !== 'project-history' || !['trace-reset', 'trace-more'].includes(action)) return false;
    if (action === 'trace-more') limit += 40;
    else {
      ticket = '';
      kind = '';
      limit = 40;
    }
    renderApp();
    if (action === 'trace-more') {
      const first = document.querySelectorAll('.project-history li.list-row')[limit - 40];
      if (first) {
        first.tabIndex = -1;
        first.focus();
      }
    } else document.querySelector(action === 'trace-reset' ? '[data-trace="kind"]' : '#page-title')?.focus();
    return true;
  }
  return { view, handle, change };
}
