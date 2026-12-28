import { verificationStamp } from './autonomy.mjs';
import { goalDependencies, goalDraft } from './goal-plan.mjs';
import { goalRoadmap, verifiedGoalAncestors } from './goal-roadmap.mjs';
import { matchesGoalTicket } from './goal-schedule.mjs';
import { canSplitGoalTicket, checkExecutionPlan, identifyChanges, proposeSplit } from './goal-structure.mjs';
import { missionTokens, runTokens } from './mission-budget.mjs';
import { id as newId, now } from './store.mjs';

const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);

// Two fresh builds failed independent checks on the same direct parent.
// Replayed checks on an unchanged build count once, and neither worker
// prose nor an uncorroborated queue entry can create a ticket.
function repeatedFailures(parent, job, runs) {
  const builds = new Set();
  for (const step of job.goalReplans ?? []) {
    const run = runs.find(r => r.id === step.runId);
    if (
      step.trigger !== 'checks' ||
      step.revision !== parent.revision ||
      run?.queueId !== job.id ||
      run.missionId !== job.missionId ||
      run.phaseId !== step.phaseId ||
      run.revision !== parent.revision ||
      !job.runIds.includes(run.id) ||
      run.type !== 'verification' ||
      run.status !== 'failed' ||
      run.report?.passed !== false
    )
      continue;
    const build = runs.find(r => r.id === run.postBuild?.buildRunId);
    if (
      build?.type === 'execute' &&
      build.queueId === job.id &&
      build.missionId === job.missionId &&
      build.phaseId === step.phaseId &&
      build.revision === parent.revision &&
      job.runIds.includes(build.id)
    )
      builds.add(build.id);
  }
  return builds.size >= 2 && verificationStamp(parent, runs)?.reviewRunId === parent.verified.reviewRunId;
}

// Replan only at a quiescent boundary. A completed branch must retain
// its exact signed contract and evidence. A pending branch must still be
// untouched, with the original approval, revision and worker assignment.
function atBoundary(t, job, runs, verified, sign, mission, project, plan) {
  const phase = t.phases[0];
  if (
    !job ||
    t.deletedAt ||
    t.restoredAt ||
    t.workspace !== project.workspace ||
    t.provider !== plan.provider ||
    t.phases.length !== 1 ||
    phase.name !== 'Build' ||
    t.condition ||
    t.questions?.length ||
    t.executionBlocker ||
    t.loopGuard ||
    phase.checksPending ||
    phase.reviewPending ||
    job.missionId !== mission.runId ||
    job.workspace !== project.workspace ||
    job.firstPhaseId !== phase.id ||
    job.first?.provider !== plan.provider ||
    job.mode !== 'continue' ||
    job.accessMode !== 'inherit' ||
    job.signature !== sign(t).signature ||
    job.pauseRequested ||
    job.manualPause ||
    job.autopilotPaused ||
    job.waitingOn ||
    job.completion ||
    job.approval ||
    !same(
      job.runIds,
      runs.map(r => r.id)
    ) ||
    runs.some(r => r.queueId !== job.id || r.revision !== t.revision)
  )
    return false;
  if (!verified.has(t.id))
    return (
      ['queued', 'blocked'].includes(job.status) &&
      !job.activeRunId &&
      !runs.length &&
      t.status === 'ready' &&
      !t.workCopy &&
      !t.verified &&
      phase.status === 'pending'
    );
  const stamp = verificationStamp(t, runs);
  return (
    job.status === 'completed' &&
    stamp &&
    'tree' in stamp &&
    runs.at(-1)?.id === stamp.reviewRunId &&
    (!job.activeRunId || job.activeRunId === stamp.reviewRunId) &&
    ['tree', 'reviewRunId', 'buildRunId', 'checksRunId'].every(k => stamp[k] === t.verified[k])
  );
}

// Called synchronously after ordinary pause, permission, plan and dependency
// checks. Only the coordinator can introduce a regression prerequisite.
export function insertRegression({ store, mission, project, ticket, job, enqueue, sign }) {
  const ids = mission.ticketIds;
  if (
    !ticket.dependencies.length ||
    job.runIds.length ||
    ticket.goalPreparation ||
    !mission.scoped ||
    mission.level !== 'L3' ||
    mission.status !== 'running' ||
    mission.ownerStopped ||
    !mission.limits?.subscriptionOnly ||
    !mission.limits.localWorkers ||
    project.autonomy !== 'L3' ||
    !project.goalProject ||
    project.isolation !== 'ticket' ||
    mission.restructures?.some(c => c.integrationId === ticket.id) ||
    !same(job, store.get('queue', job.id))
  )
    return false;

  const jobs = store.where('queue', 'projectId', project.id);
  const candidates = jobs.filter(
    j =>
      ticket.dependencies.includes(j.ticketId) &&
      j.goalReplans?.length >= 2 &&
      j.missionId === mission.runId &&
      j.status === 'completed'
  );
  if (!candidates.length || jobs.length !== ids.length) return false;

  const plan = store.get('runs', mission.goalRunId);
  if (
    plan.status !== 'succeeded' ||
    plan.type !== 'scope' ||
    !same(plan.importedTicketIds, ids) ||
    new Set(ids).size !== ids.length ||
    !same(plan.context.project, project) ||
    plan.goal.maxTokens !== mission.limits.maxTokens ||
    plan.goal.maxMinutes !== mission.limits.maxMinutes ||
    runTokens(plan) !== mission.budget?.spent ||
    plan.startedAt !== mission.budget.startedAt
  )
    return false;
  const drafts = checkExecutionPlan(plan, mission, project);
  const tickets = ids.map(id => store.get('tickets', id));
  const byId = new Map(tickets.map(t => [t.id, t]));
  const verified = verifiedGoalAncestors(mission, byId, true);
  const queue = new Map(jobs.map(j => [j.ticketId, j]));
  const history = store.where('runs', 'projectId', project.id, { includeDeleted: true });
  if (
    drafts.length !== ids.length ||
    history.some(
      r =>
        r.deletedAt ||
        r.restoredAt ||
        (r.type !== 'verification' && !runTokens(r)) ||
        (r.id !== plan.id &&
          (r.missionId !== mission.runId ||
            !byId.has(r.ticketId) ||
            !['execute', 'verification', 'review'].includes(r.type) ||
            !['succeeded', 'failed'].includes(r.status)))
    ) ||
    !ticket.dependencies.every(id => verified.has(id)) ||
    !tickets.every(
      (t, i) =>
        matchesGoalTicket(plan, project, t, i) &&
        atBoundary(
          t,
          queue.get(t.id),
          history.filter(r => r.ticketId === t.id),
          verified,
          sign,
          mission,
          project,
          plan
        )
    )
  )
    return false;

  const changes = plan.restructures ?? [];
  const covered = new Set(changes.filter(c => c.reason === 'recovery').flatMap(c => byId.get(c.prepId).dependencies));
  if (
    !candidates.some(
      j =>
        !covered.has(j.ticketId) &&
        repeatedFailures(
          byId.get(j.ticketId),
          j,
          history.filter(r => r.ticketId === j.ticketId)
        )
    )
  )
    return false;

  // Critical path priority may select a later sibling first. Insert before
  // the earliest eligible sibling so every shared edge remains backward.
  const selected = ids.indexOf(ticket.id);
  if (selected < 1 || !canSplitGoalTicket(drafts[selected])) return false;
  const index = ticket.goalGraph
    ? tickets.findIndex(
        (t, i) =>
          !t.goalPreparation &&
          !verified.has(t.id) &&
          canSplitGoalTicket(drafts[i]) &&
          same(t.dependencies, ticket.dependencies)
      )
    : selected;
  if (index < 1) return false;
  const original = 1 + tickets.slice(0, index).filter(t => !t.goalPreparation).length;
  const proposal = proposeSplit(
    plan,
    project,
    changes,
    original,
    'recovery',
    missionTokens(mission, history),
    verified.size
  );
  if (!proposal) return false;

  const total = proposal.tickets.length;
  const prepId = newId();
  const ticketIds = ids.toSpliced(index, 0, prepId);
  const updates = [];
  for (const [i, t] of tickets.entries()) {
    if (i < index) continue;
    const pos = i + 1;
    const draft = goalDraft(proposal.tickets[pos], t.goalFinal, project);
    const dependencies = goalDependencies(proposal.tickets, ticketIds, pos);
    if (verified.has(t.id)) {
      // An independent sibling may already be verified. Do not renumber
      // any prerequisites recorded in its reviewed requirements.
      if (!same(t.dependencies, dependencies) || draft.requirements.trim() !== t.requirements) return false;
      continue;
    }
    updates.push({ t, pos, requirements: draft.requirements.trim(), dependencies });
  }
  const position = i => ({ index: i + 1, total, next: proposal.tickets[i + 1]?.title ?? null });
  store.atomic(() => {
    const prep = store.newTicket(
      project,
      {
        ...goalDraft(proposal.tickets[index], false, project),
        provider: plan.provider
      },
      prepId
    );
    store.put('tickets', {
      ...prep,
      goalRunId: plan.id,
      goalFinal: false,
      goalPreparation: true,
      ...(ticket.goalGraph ? { goalGraph: true } : {}),
      status: 'ready',
      dependencies: ticket.dependencies,
      goalPosition: position(index)
    });
    for (const { t, pos, requirements, dependencies } of updates) {
      const updated = {
        ...t,
        requirements,
        dependencies,
        goalPosition: position(pos),
        updatedAt: now()
      };
      store.put('tickets', updated);
      store.put('queue', { ...queue.get(t.id), ...sign(updated), updatedAt: now() });
    }
    const next = enqueue({ ticketId: prep.id, mode: 'continue', accessMode: 'inherit' });
    store.put('queue', { ...next, missionId: mission.runId });
    const structure = identifyChanges(proposal.changes, ticketIds);
    store.put('runs', { ...plan, ...structure, importedTicketIds: ticketIds });
    store.put('local_settings', {
      ...mission,
      ...structure,
      ticketIds,
      roadmap: goalRoadmap(ticketIds.map(id => store.get('tickets', id)))
    });
  });
  return true;
}
