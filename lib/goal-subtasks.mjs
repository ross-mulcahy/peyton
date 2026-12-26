import { expectedCriteria } from './review-proof.mjs';

export function currentGate(job, ticket, run, mission) {
  return !(
    !ticket.goalRunId ||
    !mission?.goalRunId ||
    mission.status !== 'running' ||
    mission.ownerStopped ||
    mission.runId !== job.missionId ||
    mission.runId !== run.missionId ||
    mission.goalRunId !== ticket.goalRunId ||
    !mission.ticketIds.includes(ticket.id) ||
    job.projectId !== mission.projectId ||
    run.projectId !== mission.projectId ||
    ticket.projectId !== mission.projectId ||
    job.ticketId !== ticket.id ||
    run.ticketId !== ticket.id ||
    run.queueId !== job.id ||
    run.revision !== ticket.revision ||
    !ticket.phases.some(p => p.id === run.phaseId) ||
    job.status !== 'running' ||
    job.activeRunId !== run.id ||
    job.runIds.at(-1) !== run.id
  );
}

// Plan at most one split per phase. IDs come from the original ticket.
// Separate unrelated edits only if both have concrete, disjoint locations.
export function splitCriteria(ticket, run) {
  const phase = ticket.phases.find(p => p.id === run.phaseId);
  if (phase?.reviewFailures !== 1 || !run.reviewOf?.checksRunId || run.reviewOf.truncated || run.reviewOf.workingCopy)
    return;
  const issues = (run.review.findings ?? []).filter(f => f.severity !== 'minor' && f.breaks);
  const unmet = (run.review.criteria ?? []).filter(c => c.status === 'not_met').map(c => c.id);
  const ids = expectedCriteria(ticket, run.context?.project?.testProfile, undefined, undefined).filter(id =>
    unmet.includes(id)
  );
  if (
    ids.length < 2 ||
    ids.length !== unmet.length ||
    !ids.every(id => issues.some(f => f.breaks === id)) ||
    issues.some(f => !ids.includes(f.breaks) || !f.file)
  )
    return;
  const first = issues.find(f => f.severity === 'blocker')?.breaks ?? ids[0];
  const files = new Set(issues.filter(f => f.breaks === first).map(f => f.file));
  if (issues.some(f => f.breaks !== first && files.has(f.file))) return;
  return [[first], ids.filter(id => id !== first)];
}

// Local verification and model turns always return to the ordinary queue
// for pause, prerequisite, time, reservation and workspace checks.
function pending(ticket, phase, buildId, changes) {
  const updated = { ...phase };
  delete updated.reviewPending;
  if (buildId)
    updated.checksPending = {
      runId: buildId,
      revision: ticket.revision,
      reviewAfter: true,
      at: new Date().toISOString()
    };
  return {
    ticket: {
      ...ticket,
      condition: buildId ? 'checks_pending' : 'review_changes',
      phases: ticket.phases.map(p => (p.id === phase.id ? updated : p))
    },
    changes
  };
}

export function browserRetry(ticket, run, replan, build) {
  const phase = ticket.phases.find(p => p.status !== 'completed');
  const checks = run.report?.checks;
  if (
    replan?.trigger !== 'checks' ||
    replan.runId !== run.id ||
    phase?.id !== run.phaseId ||
    phase.checkFailures !== 1 ||
    !ticket.goalFinal ||
    !run.context?.project?.goalWeb ||
    run.provider !== 'local' ||
    run.context.ticket?.phases?.find(p => p.id === phase.id)?.checksPending?.reviewAfter !== true ||
    !run.report.tree ||
    !checks?.some(c => c.kind === 'test' && c.passed && c.tests?.status === 'observed') ||
    checks.at(-1)?.kind !== 'browser-ui' ||
    checks.at(-1).passed !== false ||
    checks.slice(0, -1).some(c => !c.passed) ||
    !build ||
    build.type !== 'execute' ||
    build.status !== 'succeeded' ||
    build.id !== run.postBuild.buildRunId ||
    build.goalChange?.after !== run.report.tree ||
    ['projectId', 'missionId', 'queueId', 'ticketId', 'phaseId', 'revision'].some(k => build[k] !== run[k])
  )
    return;
  return pending(ticket, phase, build.id, { replay: { buildId: build.id } });
}

// A passing intermediate check cannot satisfy a dependency. Send a transient
// browser failure through two clean runs or continue the remaining review
// work after a checked first edit. Neither route can accept a ticket.
export function advanceSubtask(job, ticket, run, mission) {
  const step = job.goalReplans?.at(-1);
  const phase = ticket.phases.find(p => p.status !== 'completed');
  if (
    !step ||
    !currentGate(job, ticket, run, mission) ||
    run.type !== 'verification' ||
    run.status !== 'succeeded' ||
    !run.report?.passed ||
    !run.report.tree ||
    !run.postBuild?.buildRunId ||
    phase?.reviewPending?.checksRunId !== run.id ||
    phase.reviewPending.buildRunId !== run.postBuild.buildRunId ||
    run.phaseId !== phase.id ||
    step.phaseId !== phase.id ||
    run.revision !== ticket.revision ||
    step.revision !== ticket.revision ||
    ticket.condition !== 'review_pending'
  )
    return;
  const buildId = run.postBuild.buildRunId;
  if (step.replay && step.replay.buildId === buildId && !step.replay.first && job.runIds.at(-2) === step.runId)
    return pending(ticket, phase, buildId, { replay: { ...step.replay, first: run.id } });
  if (step.split && !step.checkpoint && job.runIds.at(-3) === step.runId && job.runIds.at(-2) === buildId)
    return pending(ticket, phase, null, { checkpoint: { buildId, checkId: run.id } });
}

export function splitAdvice(job, ticket, phase, last) {
  const step = job.goalReplans?.at(-1);
  if (
    !Array.isArray(step?.split) ||
    step.revision !== ticket.revision ||
    step.phaseId !== phase.id ||
    ticket.condition !== 'review_changes' ||
    (step.checkpoint?.checkId ?? step.runId) !== last?.id
  )
    return '';
  if (
    step.split.length !== 2 ||
    step.split.some(
      ids => !Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== 'string' || !/^AC[1-9]\d?$/.test(id))
    )
  )
    return '';
  const [first, rest] = step.split.map(ids => ids.join(', '));
  return (
    'GOAL REPAIR. ' +
    (step.checkpoint
      ? 'Part 2 of 2. Local checks passed after the first edit for ' +
        first +
        '. Address ' +
        rest +
        ' and check the whole change against all prior findings before independent review. '
      : 'Part 1 of 2. Address ' +
        first +
        ' and its regression coverage first. Peyton will run the full checks before assigning ' +
        rest +
        '. Report only this subtask and do not claim the other criteria are fixed. ') +
    'Preserve the original contract, file boundaries and all checks.\n'
  );
}
