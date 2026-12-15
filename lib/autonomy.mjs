import { fail } from './store.mjs';
import { blockers, assertUnblocked } from './planning.mjs';
import { reviewUnresolved } from './ticket-state.mjs';

// How much Peyton may do on a project without asking the owner.
// Every level keeps the same hard gates: new permissions, paid work beyond the
// owner's allowance, scope or requirement changes, answering its own questions,
// real-service confirmation and publishing always wait for the owner.
export const autonomyLevels = [
  {
    id: 'L0',
    label: 'L0 · Ask',
    summary: 'Run one phase, then pause for you before the next.',
    available: true
  },
  {
    id: 'L1',
    label: 'L1 · Continue',
    summary:
      'Run a started ticket through its assigned phases, Peyton’s checks, fix attempts and independent review, pausing at every gate.',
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
      'L2, plus: once you import the scoped tickets (or press Start), Peyton runs every open ticket in dependency order within a time and token cap, skips tickets that need you or wait on something outside Peyton while independent tickets keep running, parks confirmed local test failures in separate ticket copies, stops for shared or unknown failures or when nothing else can run, and finishes with a report for your batch review.',
    available: true
  }
];
export const defaultAutonomy = 'L1';

/** @param {{ autonomy?: string } | null | undefined} project */
export function autonomyLevel(project) {
  return autonomyLevels.some(level => level.id === project?.autonomy) ? project.autonomy : defaultAutonomy;
}

/** @param {unknown} value */
export function validateAutonomy(value) {
  if (value === undefined || value === null || value === '') return defaultAutonomy;
  const level = autonomyLevels.find(item => item.id === value);
  if (!level) throw fail('Choose an autonomy level from L0 to L3.');
  if (!level.available) throw fail(`${level.label} is not available yet.`);
  return level.id;
}

// L0 never continues past a phase on its own, whatever mode the queue entry asked for.
/** @param {{ autonomy?: string } | null | undefined} project @param {string} [requested] */
export function queueMode(project, requested) {
  if (autonomyLevel(project) === 'L0') return 'one';
  return requested ?? 'continue';
}

/** @param {{ autonomy?: string } | null | undefined} project */
export const autopilot = project => ['L2', 'L3'].includes(autonomyLevel(project));

const changedFiles = run =>
  Boolean(
    run.activityLedger?.files?.length ||
    run.result?.evidence?.filesChanged?.length ||
    (run.artifacts ?? []).some(artifact => artifact.kind === 'diff')
  );

// "Verified by Peyton": the last run that changed files in this revision passed its
// claim check, and after it Peyton's own checks passed and the independent review
// approved. Returns the evidence, or null. Text-only tickets are never verified.
export function verificationStamp(ticket, runs) {
  const current = runs.filter(run => run.ticketId === ticket.id && run.revision === ticket.revision);
  const lastEdit = current.findLastIndex(
    run => run.type === 'execute' && run.status === 'succeeded' && changedFiles(run)
  );
  if (lastEdit < 0 || current[lastEdit].claimCheck?.passed === false) return null;
  const after = current.slice(lastEdit + 1);
  if (after.some(run => run.type === 'execute' && changedFiles(run))) return null;
  const checks = after.find(run => run.type === 'verification' && run.status === 'succeeded');
  const review = after.find(run => run.type === 'review' && run.review?.verdict === 'approve');
  if (!checks || !review) return null;
  return {
    revision: ticket.revision,
    buildRunId: current[lastEdit].id,
    checksRunId: checks.id,
    reviewRunId: review.id,
    followUps: review.review.followUps ?? 0
  };
}

// Sets or clears the "Verified by Peyton" stamp whenever a ticket's status is
// settled, whichever path completed its last phase.
export function stampVerification(ticket, runs) {
  const stamp = ticket.status === 'review' ? verificationStamp(ticket, runs) : null;
  if (stamp) ticket.verified = { ...stamp, at: new Date().toISOString() };
  else delete ticket.verified;
  return ticket;
}

// A verified ticket waiting for the owner's acceptance, with nothing else outstanding.
export function verifiedForDependents(ticket) {
  return (
    ticket.status === 'review' &&
    ticket.verified?.revision === ticket.revision &&
    ticket.phases.every(phase => phase.status === 'completed') &&
    !ticket.questions.some(question => !question.answer) &&
    !reviewUnresolved(ticket) &&
    !(ticket.liveConfirmation && ticket.liveConfirmation.status !== 'confirmed')
  );
}
const dispatchMet = other => other.status === 'done' || verifiedForDependents(other);

// Prerequisites for starting work. Acceptance and reopening keep the strict
// owner-accepted rule from lib/planning.mjs.
export function dispatchBlockers(ticket, tickets, project) {
  return autopilot(project) ? blockers(ticket, tickets, dispatchMet) : blockers(ticket, tickets);
}
export function assertDispatchable(ticket, tickets, project) {
  return autopilot(project) ? assertUnblocked(ticket, tickets, dispatchMet) : assertUnblocked(ticket, tickets);
}

// Decision reviews Peyton may apply by itself at L2 and above: they only continue
// or confirm work under the current plan, and answer, ask or authorize nothing.
export const autoApplyActions = ['resume', 'no_change', 'ready_for_review'];
export function autoApplicable(proposal) {
  return Boolean(
    proposal &&
    autoApplyActions.includes(proposal.action) &&
    !proposal.questions?.length &&
    !proposal.questionAnswers?.length &&
    !proposal.permissionRequest
  );
}
