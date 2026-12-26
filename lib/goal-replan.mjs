// Scheduling evidence is recorded on the original queue entry. The signed
// ticket, workspace, worker grant, attempt limits and dependencies stay fixed.
// Called only when the queue has actually authorized another repair.
export function goalRepairPlan(job, ticket, run, mission) {
  if (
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
    job.runIds.at(-1) !== run.id ||
    job.pauseRequested ||
    job.manualPause
  )
    return {};
  const trigger =
    run.type === 'verification' && run.postBuild && run.status === 'failed' && run.report?.passed === false
      ? 'checks'
      : run.type === 'review' &&
          run.status === 'succeeded' &&
          run.review?.verdict === 'changes_requested' &&
          !run.verificationRoute
        ? 'review'
        : null;
  if (!trigger || job.goalReplans?.some(r => r.runId === run.id)) return {};
  const entry = { runId: run.id, trigger, at: run.endedAt, revision: ticket.revision, phaseId: run.phaseId };
  return { goalReplans: [...(job.goalReplans ?? []), entry] };
}

// Rebuild the recovery path from the latest gate, not from model-reported
// progress. A new failure replaces the old path. Passing the local check
// releases its verification step, never a dependent ticket.
export function goalExecution(mission, plan, jobs, verified) {
  const replans = [];
  const weight = new Map();
  const recovered = new Set();
  let failures = 0;
  let activeRepair = false;
  for (const ticket of plan) {
    const job = jobs.get(ticket.id);
    if (
      !job?.goalReplans?.length ||
      job.missionId !== mission.runId ||
      job.projectId !== mission.projectId ||
      ticket.goalRunId !== mission.goalRunId ||
      ticket.projectId !== mission.projectId
    )
      continue;
    const steps = job.goalReplans.filter(
      r => r.revision === ticket.revision && job.runIds.includes(r.runId) && ticket.phases.some(p => p.id === r.phaseId)
    );
    if (!steps.length) continue;
    const phase = ticket.phases.find(p => p.id === steps.at(-1).phaseId);
    let stage = 'held';
    if (verified.has(ticket.id)) {
      stage = 'verified';
      recovered.add(ticket.id);
    } else if (
      mission.status === 'running' &&
      !mission.ownerStopped &&
      ['queued', 'running'].includes(job.status) &&
      !job.manualPause &&
      !job.pauseRequested &&
      ticket.dependencies.every(id => verified.has(id))
    ) {
      stage = phase.reviewPending ? 'review' : phase.checksPending ? 'checks' : 'repair';
      failures += steps.length;
      activeRepair ||= job.status === 'running';
      weight.set(ticket.id, stage === 'repair' ? 3 : stage === 'checks' ? 2 : 1);
    }
    for (const step of steps)
      replans.push({
        id: ticket.id,
        runId: step.runId,
        trigger: step.trigger,
        at: step.at,
        stage: step === steps.at(-1) ? stage : 'superseded'
      });
  }
  // Bring the first integration of a repaired input forward. Only its
  // direct consumers inherit the extra weight, never the entire project.
  for (const ticket of plan) {
    if (!verified.has(ticket.id) && !weight.has(ticket.id) && ticket.dependencies.some(id => recovered.has(id)))
      weight.set(ticket.id, 2);
  }
  replans.sort((a, b) => a.at?.localeCompare(b.at) ?? 0);
  // Drain outstanding edits, checks and reviews before launching another
  // speculative branch. Never wait on a paused or merely queued repair.
  return { replans, weight, contained: failures >= 2 && activeRepair, pressure: failures >= 2 };
}
