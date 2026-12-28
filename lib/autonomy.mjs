import { completeCriteria, expectedCriteria, observedChecks } from './review-proof.mjs';
import { fail } from './store.mjs';
import { blockers, assertUnblocked } from './planning.mjs';
import { reviewUnresolved } from './ticket-state.mjs';
import { coveringPermission, permissionAdministrationQuestion } from './project-permissions.mjs';
import { missionBudgetAllows } from './mission-budget.mjs';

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
export const defaultAutonomy = 'L1';

/** @param {{ autonomy?: string } | null | undefined} project */
export function autonomyLevel(project) {
  return autonomyLevels.some(level => level.id === project?.autonomy) ? project.autonomy : defaultAutonomy;
}

/** @param {unknown} value */
export function validateAutonomy(value) {
  if (value === undefined || value === null || value === '') return defaultAutonomy;
  const level = autonomyLevels.find(item => item.id === value);
  if (!level) throw fail('Choose an autonomy level from L0 to L4.');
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
export const autopilot = project => ['L2', 'L3', 'L4'].includes(autonomyLevel(project));

export const changedFiles = run =>
  Boolean(
    (run.unit && run.sourceCheckpoint?.changed) ||
    run.goalChange?.paths?.length ||
    run.activityLedger?.files?.length ||
    run.result?.evidence?.filesChanged?.length ||
    (run.artifacts ?? []).some(artifact => artifact.kind === 'diff')
  );

// "Verified by Peyton": the last run that changed files in this revision passed its
// claim check, and after it Peyton's own checks passed and the independent review
// approved. Returns the evidence, or null. Text-only tickets are never verified.
export function verificationStamp(ticket, runs) {
  const current = runs.filter(run => run.ticketId === ticket.id && run.revision === ticket.revision);
  const lastChange = current.findLast(r => r.type === 'execute' && changedFiles(r));
  const latestReview = current.findLast(r => r.type === 'review');
  const checks = current.findLast(run => run.type === 'verification');
  const review = latestReview?.review;
  const reviewed = latestReview?.reviewOf;
  if (
    !observedChecks(checks?.report) ||
    !reviewed ||
    reviewed.truncated ||
    review?.verdict !== 'approve' ||
    (review.reviewerVerdict && review.reviewerVerdict !== 'approve') ||
    review.findings?.some(f => f.severity !== 'minor' && f.breaks?.trim()) ||
    !completeCriteria(
      review.criteria,
      expectedCriteria(
        ticket,
        checks.context?.project?.testProfile,
        lastChange?.buildSteps?.ids,
        reviewed.applicationFlow
      )
    )
  )
    return null;
  const identity = checks.report.tree ? { tree: checks.report.tree } : {};
  const adopted = current.at(-1),
    adoption = adopted?.evidenceReconciliation;
  if (adoption) {
    if (
      adopted.status !== 'succeeded' ||
      adopted.type !== 'verification' ||
      !adopted.report?.passed ||
      !adopted.report.checks?.length ||
      adopted.report.checks.some(c => !c.passed) ||
      !adoption.key ||
      !adoption.operation ||
      !adoption.sha ||
      adoption.sha !== adopted.sourceCheckpoint?.sha ||
      adoption.revision !== ticket.revision ||
      adopted.projectId !== ticket.projectId ||
      !ticket.workCopy?.reviewBase ||
      ticket.workCopy.status !== 'active' ||
      latestReview?.status !== 'succeeded' ||
      latestReview.id !== adoption.reviewRunId ||
      latestReview.reviewOf?.workingCopy !== adoption.sha ||
      latestReview.review?.verdict !== 'approve' ||
      latestReview.reviewOf?.truncated ||
      !latestReview.review.criteria?.length ||
      latestReview.review.criteria.some(a => a.status !== 'met') ||
      latestReview.review.findings?.some(a => a.severity === 'blocker')
    )
      return null;
    return {
      revision: ticket.revision,
      ...identity,
      buildRunId: adopted.id,
      checksRunId: adopted.id,
      reviewRunId: latestReview.id,
      evidenceKey: adoption.key,
      build: adoption.build,
      followUps: latestReview.review.followUps ?? 0
    };
  }
  // A review of a side branch never stamps the original ticket copy.
  if (latestReview?.reviewOf?.workingCopy || latestReview?.verificationRoute) return null;
  const saved = latestReview?.reviewOf?.checkpoint;
  if (saved) {
    if (
      !lastChange ||
      lastChange.id !== saved.runId ||
      (lastChange.status !== 'cancelled' &&
        !(lastChange.status === 'succeeded' && (lastChange.incremental || lastChange.unit))) ||
      (lastChange.incremental && !latestReview.reviewOf.buildRunIds.includes(lastChange.incremental.parentId)) ||
      (lastChange.unit &&
        (!checks?.unitProgress?.final ||
          checks.unitProgress.sha !== saved.sha ||
          (lastChange.unit.parentId && !latestReview.reviewOf.buildRunIds.includes(lastChange.unit.parentId)))) ||
      lastChange.sourceCheckpoint?.sha !== saved.sha ||
      !checks ||
      checks.postBuild?.checkpoint?.sha !== saved.sha ||
      checks.postBuild.buildRunId !== lastChange.id ||
      checks.status !== 'succeeded' ||
      !checks.report?.passed ||
      current.indexOf(checks) <= current.indexOf(lastChange) ||
      current.indexOf(latestReview) <= current.indexOf(checks) ||
      latestReview.status !== 'succeeded' ||
      latestReview.review?.verdict !== 'approve' ||
      !latestReview.reviewOf.buildRunIds.includes(saved.runId)
    )
      return null;
    return {
      revision: ticket.revision,
      buildRunId: saved.runId,
      checksRunId: checks.id,
      reviewRunId: latestReview.id,
      checkpoint: saved.sha,
      followUps: latestReview.review.followUps ?? 0
    };
  }
  const proof = latestReview?.reviewOf?.recovered;
  if (proof) {
    if (
      !lastChange ||
      !checks ||
      !ticket.recoveryReceipt?.summary ||
      ticket.recoveryReceipt.revision !== ticket.revision ||
      ticket.recoveryReceipt.missionId !== proof.missionId ||
      ticket.recoveryReceipt.runId !== checks.id ||
      proof.checksRunId !== checks.id ||
      checks.status !== 'succeeded' ||
      !checks.report?.passed ||
      current.indexOf(checks) <= current.indexOf(lastChange) ||
      current.indexOf(latestReview) <= current.indexOf(checks) ||
      latestReview.status !== 'succeeded' ||
      latestReview.review?.verdict !== 'approve' ||
      !latestReview.reviewOf.buildRunIds.includes(lastChange.id)
    )
      return null;
    return {
      revision: ticket.revision,
      ...identity,
      buildRunId: lastChange.id,
      checksRunId: checks.id,
      reviewRunId: latestReview.id,
      recoveryMissionId: proof.missionId,
      followUps: latestReview.review.followUps ?? 0
    };
  }
  if (
    !lastChange ||
    lastChange.status !== 'succeeded' ||
    lastChange.claimCheck?.passed !== true ||
    lastChange.testIntegrity?.passed === false ||
    lastChange.incompleteCapture ||
    (ticket.goalRunId && (!lastChange.goalChange || lastChange.goalChange.after !== checks.report.tree)) ||
    checks.status !== 'succeeded' ||
    (checks.postBuild?.buildRunId !== lastChange.id &&
      !(
        checks.recoveryOf === lastChange.id &&
        lastChange.result?.outcome === 'blocked' &&
        checks.capabilityRecovery?.resolvedAt &&
        checks.hostResult?.state === 'passed' &&
        checks.missionId &&
        checks.missionId === latestReview.missionId &&
        reviewed.checksRunId === checks.id
      )) ||
    current.indexOf(checks) <= current.indexOf(lastChange) ||
    current.indexOf(latestReview) <= current.indexOf(checks) ||
    latestReview.status !== 'succeeded' ||
    !reviewed.buildRunIds?.includes(lastChange.id) ||
    (reviewed.checksRunId && reviewed.checksRunId !== checks.id)
  )
    return null;
  return {
    ...identity,
    revision: ticket.revision,
    buildRunId: lastChange.id,
    checksRunId: checks.id,
    reviewRunId: latestReview.id,
    followUps: review.followUps ?? 0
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
    !ticket.completion?.criteria?.some(row => row.state !== 'met') &&
    // The host-only shortcut for skipping a Verify phase is stricter than
    // dependency release. Fully reviewed criteria still support the latter.
    !ticket.completion?.gaps?.some(
      gap =>
        gap !== 'remaining acceptance evidence' ||
        !ticket.completion.criteria?.length ||
        ticket.completion.reviewRunId !== ticket.verified.reviewRunId
    ) &&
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

// Routine assessments still pass the current queue, scope, source and authority
// checks in automaticDecision and the atomic decision resolution.
export const autoApplyActions = ['resume', 'no_change', 'ready_for_review'];
export function autoApplicable(proposal) {
  return Boolean(
    proposal && autoApplyActions.includes(proposal.action) && !proposal.questions?.length && !proposal.permissionRequest
  );
}
export function decisionContinues(ticket, review) {
  const resolved = new Set((review?.proposal?.questionAnswers ?? []).map(answer => answer.questionId));
  return (
    ['resume', 'reopen', 'authorize'].includes(review?.proposal?.action) ||
    Boolean(
      review?.proposal?.action === 'no_change' &&
      (review.waitForAnswers || resolved.size > 0) &&
      !ticket.executionBlocker &&
      !ticket.questions.some(q => !q.answer && !resolved.has(q.id)) &&
      ticket.phases.some(p => p.status !== 'completed')
    )
  );
}

// L1 already authorizes continuing a started ticket. A routine assessment must
// not add a second click after an answer, or renew a stopped mission's budget.
export function automaticDecision({ project, ticket, review, job, mission, paused, runs = [], clock = Date.now() }) {
  const proposal = review?.proposal;
  if (autonomyLevel(project) === 'L0' || paused || !proposal || proposal.questions?.length) return false;
  if (autonomyLevel(project) === 'L1' && !job) return false;
  const covered = proposal.action === 'authorize' && coveringPermission(project, proposal.permissionRequest);
  const repair = proposal.action === 'reopen' && !proposal.permissionRequest;
  if (!autoApplicable(proposal) && !covered && !repair) return false;
  if (ticket.status === 'done') return proposal.action === 'no_change';
  if (decisionContinues(ticket, review)) {
    if (!job || job.mode !== 'continue' || job.status === 'running') return false;
    if (mission && !missionBudgetAllows(mission, runs, clock)) return false;
    if (mission && mission.status !== 'running') {
      if (
        mission.status !== 'stopped' ||
        mission.stopKind !== 'waiting' ||
        !mission.waiting?.some(item => item.ticketId === ticket.id) ||
        !missionBudgetAllows(mission, runs, clock)
      )
        return false;
    }
    if (job.pauseRequested && !job.autopilotPaused) return false;
    if (job.manualPause || /^(?:Paused by you\.|Will pause after)/.test(job.reason ?? '')) return false;
    if (job.autopilotPaused && mission?.stopKind !== 'waiting') return false;
    if (job.status === 'paused' && !job.waitingOn && !job.autopilotPaused) return false;
    if (
      (repair || covered) &&
      proposal.phaseId &&
      !ticket.phases.some(p => p.id === proposal.phaseId && p.status === 'completed')
    )
      return false;
    if (repair && !proposal.phaseId) return false;
    const resolved = new Set((proposal.questionAnswers ?? []).map(answer => answer.questionId));
    if (
      ticket.questions.some(
        q => !q.answer && !resolved.has(q.id) && !(covered && permissionAdministrationQuestion(q.question))
      )
    )
      return false;
  }
  return true;
}
