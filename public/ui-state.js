import { providerDisplay } from './provider-display.js';
import { awaitingObservation } from './blocker-guidance.js';
import { plainReason } from './plain-reason.js';
import { ownerFileRequest } from './owner-file.js';
import { saveAsBuild, localEvidenceBlock } from './app-connector.js';
export function recentProjects(projects, workspace, opened = [], limit = 5) {
  const available = projects.filter(project => project.workspace === workspace);
  const ordered = [...new Set(opened)].map(id => available.find(project => project.id === id)).filter(Boolean);
  return [
    ...ordered,
    ...available
      .filter(project => !ordered.includes(project))
      .toReversed()
      .sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')))
  ].slice(0, limit);
}
export function rememberProject(storage, project) {
  const key = `peyton-recent-projects-${project.workspace}`;
  let ids = [];
  try {
    const saved = JSON.parse(storage.getItem(key) || '[]');
    if (Array.isArray(saved)) ids = saved.filter(id => typeof id === 'string');
  } catch {
    /* Start a fresh local list. */
  }
  storage.setItem(key, JSON.stringify([project.id, ...ids.filter(id => id !== project.id)].slice(0, 50)));
}
export function recentIds(storage, workspace) {
  try {
    const ids = JSON.parse(storage.getItem(`peyton-recent-projects-${workspace}`) || '[]');
    return Array.isArray(ids) ? ids : [];
  } catch {
    return [];
  }
}
export function ticketSignals(ticket, data) {
  const runs = data.runs.filter(run => run.ticketId === ticket.id);
  const run = runs.at(-1),
    output = runs.filter(run => ['execute', 'verification'].includes(run.type) && run.status !== 'running').at(-1);
  const job = (data.queue ?? []).find(
    job => job.ticketId === ticket.id && !['completed', 'cancelled'].includes(job.status)
  );
  const review = ticket.decisionReviews?.at(-1);
  return {
    progress: `${run?.id ?? ''}:${run?.status ?? ''}`,
    questions: JSON.stringify([
      ticket.verificationRoute,
      ticket.questions.map(q => [q.id, q.answer]),
      review?.id,
      review?.status,
      ticket.notes.map(n => n.id)
    ]),
    results: `${output?.id ?? ''}:${output?.status ?? ''}:${ticket.status}`,
    queue: `${job?.id ?? ''}:${job?.status ?? ''}:${data.spending?.[ticket.id]?.spentUsd ?? 0}`,
    runs: runs.map(run => `${run.id}:${run.status}`).join('|')
  };
}
const pendingReview = ticket =>
  (ticket.decisionReviews ?? []).some(r =>
    ['pending', 'running', 'ready', 'awaiting_provider', 'failed', 'interrupted'].includes(r.status)
  );
export const ticketQueueAttention = (ticket, data) =>
  ticket.status !== 'done' &&
  (pendingReview(ticket) ||
    (data.queue ?? []).some(
      j =>
        j.ticketId === ticket.id &&
        (j.status === 'awaiting_approval' || (j.status === 'paused' && ticket.condition !== 'blocked'))
    ));
export const ticketNeedsAttention = (ticket, data, hasBlockers = false) =>
  ticket.status !== 'done' &&
  Boolean(
    (ticket.condition && ticket.condition !== 'blocked') ||
    ticketQueueAttention(ticket, data) ||
    ticket.status === 'review' ||
    hasBlockers ||
    (ticket.questions ?? []).some(q => !q.answer) ||
    ['awaiting_confirmation', 'artifact_unavailable'].includes(ticket.liveConfirmation?.status)
  );
export function primaryAction(ticket, data) {
  if (ticket.status === 'done')
    return { key: 'results', label: 'View deliverables', message: 'This ticket has been accepted.' };
  const active = data.runs.find(run => run.ticketId === ticket.id && run.status === 'running');
  if (active) return { key: 'progress', label: 'View progress', message: `${active.phaseName} is running.` };
  if (['awaiting_confirmation', 'artifact_unavailable'].includes(ticket.liveConfirmation?.status))
    return {
      key: 'live',
      label: `Confirm real ${livePlanOf(ticket.liveConfirmation).service}`,
      message: `Automated work is finished. Your live ${livePlanOf(ticket.liveConfirmation).service} confirmation is required.`
    };

  const review = ticket.decisionReviews?.at(-1);
  if (review && ['pending', 'running', 'ready', 'awaiting_provider', 'failed', 'interrupted'].includes(review.status))
    return {
      key: 'questions',
      label: review.status === 'ready' ? 'Review recommendation' : 'View assessment',
      message:
        review.status === 'ready'
          ? decisionAction(ticket, review.proposal).next
          : 'Peyton’s decision assessment is pending or needs attention.'
    };
  const questions = ticket.questions.filter(q => !q.answer);
  if (questions.length)
    return {
      key: 'questions',
      label: 'Answer questions',
      message: `${questions.length} unanswered question${questions.length === 1 ? '' : 's'} blocking progress.`
    };
  if (ticket.verificationRoute)
    return { key: 'progress', label: 'View verification evidence', message: ticket.verificationRoute.next };
  if (
    !ticket.appConnector &&
    !localEvidenceBlock(ticket) &&
    ticket.executionBlocker?.owner === 'peyton' &&
    ticket.appCheckAccess &&
    data.projects?.find(p => p.id === ticket.projectId)?.signing?.bundle === 'build/Peyton Mail.app'
  )
    return saveAsBuild(ticket, data)
      ? {
          key: 'app-connector',
          label: 'Review corrected app',
          message:
            'The corrected Save As connector passed isolated checks. Review the change from the older pinned build.'
        }
      : {
          key: 'results',
          label: 'View verification blocker',
          message:
            ticket.appCheckAccess.state === 'adapter-blocked'
              ? ticket.appCheckAccess.detail
              : 'Access is already approved. Peyton will use the saved permission when the queue permits.'
        };
  if (
    !ticket.appConnector &&
    !localEvidenceBlock(ticket) &&
    ticket.executionBlocker?.owner === 'peyton' &&
    data.projects?.find(p => p.id === ticket.projectId)?.signing?.bundle === 'build/Peyton Mail.app'
  )
    return {
      key: 'app-connector',
      label: 'Review scoped app check',
      message: 'Review the implemented access before enabling this check.'
    };
  if (ticket.appConnector && ticket.appConnector.status !== 'passed')
    return {
      key: 'app-connector',
      label: 'View app check',
      message:
        ticket.appConnector.status === 'needs-sign-in'
          ? 'Sign in in the app window. Peyton will continue automatically.'
          : ticket.appConnector.status === 'failed'
            ? 'The app check stopped. Review the saved result.'
            : 'Peyton is preparing the approved app check.'
    };
  if (ticket.condition === 'blocked' && ticket.executionBlocker)
    return {
      key: 'results',
      label: 'View verification blocker',
      message: 'Blocked on Peyton: ' + ticket.executionBlocker.reason
    };
  const autopilot = ['L2', 'L3', 'L4'].includes(data.projects?.find(p => p.id === ticket.projectId)?.autonomy);
  if (
    ticket.dependencies?.some(id => {
      const other = data.tickets.find(t => t.id === id);
      return other?.status !== 'done' && !(autopilot && verifiedByPeyton(other));
    })
  )
    return {
      key: 'dependencies',
      label: 'View dependencies',
      message: 'Waiting for prerequisite work to be accepted.'
    };
  if (ticket.status === 'review')
    return {
      key: 'review',
      label: 'Review deliverables',
      message: verifiedByPeyton(ticket)
        ? 'Verified by Peyton: its checks passed and the independent review approved. Final acceptance is yours.'
        : 'All phases are complete. Final acceptance is yours.'
    };
  if (ticket.status === 'done')
    return { key: 'results', label: 'View deliverables', message: 'This ticket has been accepted.' };
  const job = data.queue?.find(job => job.ticketId === ticket.id && !['completed', 'cancelled'].includes(job.status));
  if (job)
    return {
      key: 'queue',
      label:
        job.status === 'paused'
          ? 'Review & resume'
          : job.status === 'awaiting_approval'
            ? 'Review paid phase'
            : 'Manage queue',
      message: job.reason || `This ticket is ${job.status.replaceAll('_', ' ')} in the queue.`
    };
  if (!ticket.baseline && (!ticket.requirements || !ticket.acceptance))
    return {
      key: 'editor',
      label: 'Refine ticket',
      message: 'Add requirements and acceptance criteria before execution.'
    };
  const phase = ticket.phases.find(p => p.status !== 'completed');
  return phase
    ? {
        key: 'phases',
        label: phase.assignment?.provider === 'manual' ? 'Complete manual phase' : 'Start ticket',
        message: `Next: ${phase.name}`
      }
    : { key: 'review', label: 'Review deliverables', message: 'Review the completed work.' };
}

export function runOutcome(run) {
  if (run.status === 'running') return 'Run in progress';
  if (run.status !== 'succeeded')
    return (
      { failed: 'Run failed', cancelled: 'Run cancelled', interrupted: 'Run interrupted' }[run.status] ||
      'Run not complete'
    );
  if (run.result?.outcome === 'blocked') return 'Blocked — phase pending';
  if (run.result?.outcome === 'needs_input') return 'Run ended — needs input';
  if (run.type === 'decision') return 'Assessment finished';
  if (run.type === 'guidance') return 'Ticket guidance ready';
  if (run.verificationRoute) return run.verificationRoute.title;
  if (run.type === 'review')
    return run.review?.verdict === 'approve' ? 'Independent review approved' : 'Independent review requested changes';
  if (run.type === 'verification') return run.report?.passed ? 'Automated checks passed' : 'Automated checks finished';
  if (run.type === 'scope') return 'Draft plan ready';
  return 'Run finished';
}

export function ticketStatusSummary(ticket, data) {
  const phases = ticket.phases ?? [],
    done = phases.filter(p => p.status === 'completed'),
    pending = phases.filter(p => p.status !== 'completed'),
    next = pending[0];
  const runs = (data.runs ?? []).filter(r => r.ticketId === ticket.id),
    active = runs.find(r => r.status === 'running');
  const review = ticket.decisionReviews?.at(-1),
    questions = (ticket.questions ?? []).filter(q => !q.answer);
  const job = (data.queue ?? []).find(j => j.ticketId === ticket.id && !['completed', 'cancelled'].includes(j.status));
  const dependencies = (ticket.dependencies ?? []).filter(
    id => (data.tickets ?? []).find(t => t.id === id)?.status !== 'done'
  );
  const result = {
    headline: 'Ticket not complete',
    completed: done.map(p => p.name),
    remaining: pending.map(p => p.name),
    owner: 'You',
    next: 'Review the ticket.',
    detail: '',
    running: false,
    activity: 'idle'
  };
  if (ticket.status !== 'done') result.remaining.push('Your final acceptance');
  const set = (headline, owner, nextStep, activity = 'idle') =>
    Object.assign(result, { headline, owner, next: nextStep, activity });
  if (ticket.status === 'done') {
    result.remaining = [];
    return set('Accepted — ticket complete', 'Nobody', 'No further action is required for this ticket.');
  }
  if (
    ticket.condition === 'workflow_loop' &&
    !active &&
    !['pending', 'running', 'ready', 'awaiting_provider', 'failed', 'interrupted'].includes(review?.status)
  )
    return set(
      'Repeated blocker — work paused',
      'You',
      ticket.loopGuard?.reason || 'Add new evidence or a decision explaining a different approach before continuing.'
    );
  if (active) {
    result.running = true;
    return set(
      active.type === 'decision' ? 'Reviewing new input' : `${active.phaseName || next?.name || 'Work'} is running`,
      active.type === 'decision'
        ? 'Peyton'
        : `Peyton · ${active.provider === 'local' ? 'local tests' : (providerDisplay(active.provider).label ?? 'assigned worker')}`,
      'No action needed from you while this run continues.',
      'running'
    );
  }
  if (['awaiting_confirmation', 'artifact_unavailable'].includes(ticket.liveConfirmation?.status)) {
    const plan = livePlanOf(ticket.liveConfirmation);
    result.remaining.unshift(`Real ${plan.service} confirmation`);
    return set(
      `Waiting for real ${plan.service} confirmation`,
      'You',
      `Test ${ticket.liveConfirmation.artifact?.label || 'the identified build'} in the real app and answer the ${plan.checks.length} live check${plan.checks.length === 1 ? '' : 's'} below. Mocks do not satisfy this check.`
    );
  }
  if (review && ['pending', 'running', 'ready', 'awaiting_provider', 'failed', 'interrupted'].includes(review.status)) {
    if (review.status === 'ready') {
      const action = decisionAction(ticket, review.proposal);
      return set(action.waiting, 'You', `${action.label}. ${action.next}`);
    }
    if (review.status === 'awaiting_provider')
      return set('Assessment needs a worker', 'You', 'Choose an allowed, connected provider for the assessment.');
    if (['failed', 'interrupted'].includes(review.status))
      return set('Assessment stopped', 'You', 'Inspect the assessment failure and retry it or dismiss it.');
    if (review.waitForAnswers && questions.length)
      return set(
        'Answers saved — waiting for remaining answers',
        'You',
        'Answer the remaining questions below. Peyton will review the answers together.'
      );
    return set(
      'Assessment queued — not running',
      'Peyton',
      data.active
        ? 'Waiting for the current run to finish, then Peyton will review your input.'
        : 'Peyton will review your saved input. No action needed from you yet.',
      'queued'
    );
  }
  if (questions.length) {
    result.remaining.unshift(`${questions.length} unanswered question${questions.length === 1 ? '' : 's'}`);
    return set('Waiting for your answer', 'You', 'Answer the outstanding questions in Questions & Decisions.');
  }
  if (ticket.verificationRoute && !job?.manualPause) {
    const route = ticket.verificationRoute;
    result.detail = route.detail;
    Object.assign(result, { verificationRoute: route });
    return set(route.title, route.owner, route.next, 'blocked');
  }
  if (
    !ticket.appConnector &&
    !localEvidenceBlock(ticket) &&
    ticket.executionBlocker?.owner === 'peyton' &&
    ticket.appCheckAccess &&
    data.projects?.find(p => p.id === ticket.projectId)?.signing?.bundle === 'build/Peyton Mail.app'
  )
    return saveAsBuild(ticket, data)
      ? set(
          'Corrected app ready for review',
          'You',
          'The Save As connector passed isolated checks. Your approved attachment access names an older build; review the corrected app target once.',
          'blocked'
        )
      : set(
          ticket.appCheckAccess.state === 'adapter-blocked'
            ? 'Approved access — blocked on Peyton'
            : 'Access already approved',
          'Peyton',
          ticket.appCheckAccess.state === 'adapter-blocked'
            ? ticket.appCheckAccess.detail
            : 'Peyton will use the saved permission when the queue permits. No new approval is needed.',
          ticket.appCheckAccess.state === 'adapter-blocked' ? 'blocked' : 'queued'
        );
  if (
    !ticket.appConnector &&
    !localEvidenceBlock(ticket) &&
    ticket.executionBlocker?.owner === 'peyton' &&
    data.projects?.find(p => p.id === ticket.projectId)?.signing?.bundle === 'build/Peyton Mail.app'
  )
    return set(
      'Review a scoped app check',
      'You',
      'Review the exact access below. After approval, Peyton will connect the validated app and continue automatically.'
    );
  if (ticket.appConnector && ticket.appConnector.status !== 'passed') {
    if (
      data.queueSettings?.paused ||
      job?.pauseRequested ||
      (job?.status === 'paused' && !/^(Blocked on Peyton:|Peyton restarted\.)/.test(job.reason ?? ''))
    )
      return set('App check paused', 'You', 'Resume the saved queue entry when you want Peyton to continue.', 'paused');
    if (ticket.appConnector.status === 'needs-sign-in')
      return set(
        'App check needs sign-in',
        'You',
        'Sign in in the Peyton Mail window opened for this check. Peyton will continue automatically.'
      );
    if (['failed', 'unavailable'].includes(ticket.appConnector.status))
      return set(
        'App check stopped',
        'You',
        ticket.appConnector.detail || 'Review the saved check. An uncertain operation will not repeat automatically.'
      );
    return set(
      'Approved app check queued',
      'Peyton',
      'Peyton will connect the validated app and run the check when the current work finishes.',
      'queued'
    );
  }
  if (ticket.condition === 'blocked' && ticket.executionBlocker) {
    Object.assign(result, { technicalHold: true });
    result.detail = ticket.executionBlocker.reason + ' ' + ticket.executionBlocker.nextAction;
    return set('Blocked — phase pending', 'Peyton', 'Peyton is stopped. ' + ticket.executionBlocker.reason, 'blocked');
  }
  if (awaitingObservation(ticket, job)) {
    if (ticket.comparison?.observation) {
      Object.assign(result, { observationRecorded: true });
      return set(
        'Observation saved',
        'Peyton',
        'Peyton has both results for assessment. No repeat test needed.',
        'paused'
      );
    }
    Object.assign(result, { observationPending: true });
    return set(
      'Waiting for your live check',
      'You',
      'Local checks passed. Record your observation on the ticket before continuing.',
      'paused'
    );
  }
  if (dependencies.length)
    return set(
      'Waiting for prerequisites',
      'Prerequisite ticket owners',
      'Complete and accept the prerequisite tickets before this ticket can continue.'
    );
  if (ticket.status === 'done')
    return set('Accepted — ticket complete', 'Nobody', 'No further action is required for this ticket.');
  if (!next)
    return set(
      'Work complete — awaiting acceptance',
      'You',
      'Review the deliverables, then accept them or request changes.'
    );
  if (job) {
    if (data.queueSettings?.paused)
      return set(
        'Queue paused — nothing running on this ticket',
        'You',
        'Unpause dispatch in Queue when you want work to continue.',
        'paused'
      );
    if (job.status === 'awaiting_approval')
      return set(
        'Waiting for paid-call approval',
        'You',
        'Review the cost estimate and approve the next paid phase in Queue.'
      );
    if (job.status === 'paused') {
      const reason = plainReason(job.reason);
      result.detail = reason.raw;
      return set(
        'Ticket paused — nothing running',
        reason.owner === 'peyton' ? 'Peyton' : 'You',
        reason.text || 'Open Queue to review the pause and resume the ticket.',
        'paused'
      );
    }
    return set(
      `${next.name} queued — not running`,
      'Peyton',
      data.active
        ? 'Waiting for another active run to finish.'
        : `Peyton will dispatch ${next.name} using the saved assignment.`,
      'queued'
    );
  }
  if (ticket.condition === 'checks_pending' && next?.checksPending)
    return set(
      `${next.name} reported done — Peyton's checks pending`,
      'You',
      `Run the project checks or queue the ticket. ${next.name} completes only when Peyton's own checks pass.`
    );
  if (ticket.condition === 'review_pending' && next?.reviewPending)
    return set(
      `${next.name} waiting for independent review`,
      'You',
      'Queue the ticket so a separate reviewer reads the change before it counts.'
    );
  if (ticket.condition === 'review_changes')
    return set(
      `Independent review requested changes to ${next.name}`,
      'You',
      'Read the review findings, then queue the ticket so the worker can address them.'
    );
  if (ticket.condition === 'checks_failed')
    return set(
      `Peyton's checks failed after ${next.name}`,
      'You',
      'Inspect the saved check output, then queue the ticket so the worker can fix it.'
    );
  const last = runs.filter(r => ['execute', 'verification'].includes(r.type) && r.revision === ticket.revision).at(-1);
  if (last && ['failed', 'cancelled', 'interrupted'].includes(last.status))
    return set(
      `${next.name} stopped — ticket not complete`,
      'You',
      'Inspect the last run, then retry or queue the remaining work.'
    );
  if (!ticket.baseline && (!ticket.requirements || !ticket.acceptance))
    return set('Ticket needs requirements', 'You', 'Add requirements and acceptance criteria before starting work.');
  if (next.assignment?.provider === 'manual')
    return set(`${next.name} requires your work`, 'You', `Complete ${next.name} and record its evidence.`);
  return set(
    done.length
      ? `${done.map(p => p.name).join(', ')} complete; ${next.name} pending`
      : 'Not started — nothing running',
    'You',
    `Start the ticket to run ${next.name} and continue through the assigned phases. Nothing is currently running or queued.`
  );
}

// Concrete action labels and receipts are generated from saved state, not model prose.
export function decisionAction(ticket, proposal) {
  const file = proposal?.action === 'authorize' ? ownerFileRequest(proposal.permissionRequest) : null;
  const phase = proposal?.phaseId
    ? ticket.phases.find(p => p.id === proposal.phaseId)
    : ticket.phases.find(p => p.status !== 'completed');
  const name = phase?.name || 'work';
  return (
    {
      authorize: file
        ? {
            label: `Allow Peyton to read ${file.name}`,
            next: `Save read-only access to this one file (not its folder or any other file) for this project and queue ${name}.`,
            waiting: 'Waiting for you to allow one file'
          }
        : {
            label: `Approve access & start ${name}`,
            next: `Save the permission shown below for this project and queue ${name} using the saved assignments. Later phases follow the saved queue plan.`,
            waiting: 'Waiting for your permission'
          },
      resume: {
        label: `Approve & continue ${name}`,
        next: `Queue ${name} using the saved assignments and project access.`,
        waiting: 'Waiting for your approval to continue'
      },
      reopen: {
        label: `Approve changes & restart ${name}`,
        next: `Reopen ${name} and later phases, then queue the work using saved assignments.`,
        waiting: 'Waiting for your approval to restart work'
      },
      revise: {
        label: 'Approve revised scope',
        next: 'Save the displayed revision and reset its phase progress. A queued ticket continues with the revised plan; otherwise work will not start automatically.',
        waiting: 'Review the scope changes below'
      },
      follow_up: {
        label: 'Create proposed tickets',
        next: 'Create the displayed follow-up tickets in this project’s Inbox for review. Work will not start automatically.',
        waiting: 'Review the proposed tickets below'
      },
      ready_for_review: {
        label: 'Send to deliverable review',
        next: 'Move the ticket to final review. You still need to accept the deliverables.',
        waiting: 'Ready for deliverable review'
      },
      clarify: {
        label: 'Save answers & review',
        next: 'Save your answers and ask Peyton to review them. No Build starts from this action.',
        waiting: 'Peyton needs your answers'
      },
      no_change: {
        label: 'Acknowledge · no work starts',
        next: 'Record this explanation only. This does not save a new permission or start work.',
        waiting: 'Explanation only — no work will start'
      }
    }[proposal?.action] || {
      label: 'Review proposal',
      next: 'Request a fresh review if the next action is unclear.',
      waiting: 'Review needed'
    }
  );
}
export function decisionReceipt(review, data) {
  const permission =
    review.approvedPermissionId &&
    (data.projects ?? []).flatMap(p => p.permissions ?? []).find(p => p.id === review.approvedPermissionId);
  const prefix =
    (review.appliedBy === 'peyton' ? 'Applied by Peyton under this project’s autopilot level. ' : '') +
    (permission
      ? `${permission.status === 'approved' ? 'Permission saved' : 'Permission was saved but has since been revoked'}: ${permission.resource} — ${permission.actions.join(', ')}. `
      : '');
  const job = (data.queue ?? []).find(j => j.id === review.continuationQueueId);
  if (job)
    return (
      prefix +
      ({
        running: 'Work is running. Peyton acts next.',
        queued: 'Work is queued. Peyton acts next.',
        completed: 'Assigned work finished. Review the ticket’s latest result.',
        cancelled: 'The queued work was cancelled. No work is running.'
      }[job.status] || `Work has not continued: ${job.reason || job.status}.`)
    );
  return (
    prefix +
    ({
      no_change: 'Explanation recorded. No permission was added and no work was started.',
      revise: 'Revised scope saved. Review the phases before starting work.',
      follow_up: 'Follow-up tickets created in the project Inbox. No work was started.',
      ready_for_review: 'Ready for your final deliverable review.',
      clarify: 'Answers saved. Peyton will review them.'
    }[review.proposal?.action] || 'Decision saved. Check current progress below.')
  );
}

// Mirrors legacyLivePlan in lib/live-confirmation.mjs for gates configured before
// live checks became configurable.
export const livePlanOf = gate =>
  gate?.plan ?? {
    service: 'Gmail',
    instructions:
      'Open the app below, check its version and build in About, sign in with Google, wait for the real Inbox to load, then click Refresh. Offline Demo does not count.',
    checks: [
      { id: 'inbox', question: 'Did the real Gmail Inbox load?' },
      { id: 'refresh', question: 'Did Refresh finish and show the Inbox without an error?' }
    ]
  };

// Mirrors verifiedForDependents' core test in lib/autonomy.mjs for display.
export const verifiedByPeyton = ticket => ticket?.status === 'review' && ticket.verified?.revision === ticket.revision;
