import { verificationStamp } from './autonomy.mjs';
import { goalDraft } from './goal-plan.mjs';
import { goalRoadmap, verifiedGoalAncestors } from './goal-roadmap.mjs';
import { matchesGoalTicket } from './goal-schedule.mjs';
import { checkExecutionPlan, identifyChanges, proposeSplit } from './goal-structure.mjs';
import { missionTokens, runTokens } from './mission-budget.mjs';
import { now } from './store.mjs';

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

// Called synchronously after ordinary pause, permission, plan and dependency
// checks. Only the untouched sink may move. No completed ticket, proof,
// allowance or worker assignment is reset, and the same sink remains final.
export function insertRegression({ store, mission, project, ticket, job, enqueue, sign }) {
  const ids = mission.ticketIds;
  if (
    !ticket.goalGraph ||
    !ticket.goalFinal ||
    !ticket.dependencies.length ||
    ticket.id !== ids.at(-1) ||
    ticket.status !== 'ready' ||
    ticket.workCopy ||
    ticket.condition ||
    ticket.verified ||
    ticket.phases.length !== 1 ||
    ticket.phases[0].status !== 'pending' ||
    job.runIds.length ||
    job.manualPause ||
    job.pauseRequested ||
    job.activeRunId ||
    job.approval ||
    job.mode !== 'continue' ||
    job.accessMode !== 'inherit' ||
    !mission.scoped ||
    mission.level !== 'L3' ||
    !mission.limits?.subscriptionOnly ||
    !mission.limits.localWorkers ||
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
    !same(plan.importedTicketIds, ids) ||
    !same(plan.context.project, project) ||
    plan.provider !== ticket.provider ||
    job.first.provider !== plan.provider ||
    plan.goal.maxTokens !== mission.limits.maxTokens ||
    plan.goal.maxMinutes !== mission.limits.maxMinutes ||
    runTokens(plan) !== mission.budget?.spent ||
    plan.startedAt !== mission.budget.startedAt ||
    checkExecutionPlan(plan, mission, project).length !== ids.length
  )
    return false;
  const tickets = ids.map(id => store.get('tickets', id));
  const byId = new Map(tickets.map(t => [t.id, t]));
  if (
    !tickets.every((t, i) => matchesGoalTicket(plan, project, t, i)) ||
    verifiedGoalAncestors(mission, byId).size !== ids.length - 1
  )
    return false;

  const history = store.where('runs', 'projectId', project.id, { includeDeleted: true });
  if (
    history.some(
      r =>
        r.deletedAt ||
        r.status === 'running' ||
        r.ticketId === ticket.id ||
        (r.type !== 'verification' && !runTokens(r))
    )
  )
    return false;
  if (
    !candidates.some(j =>
      repeatedFailures(
        byId.get(j.ticketId),
        j,
        history.filter(r => r.ticketId === j.ticketId)
      )
    )
  )
    return false;

  const proposal = proposeSplit(
    plan,
    project,
    plan.restructures ?? [],
    plan.result.tickets.length,
    'recovery',
    missionTokens(mission, history),
    ids.length - 1
  );
  if (!proposal) return false;

  const total = proposal.tickets.length;
  store.atomic(() => {
    const prep = store.newTicket(project, {
      ...goalDraft(proposal.tickets.at(-2), false, project),
      provider: plan.provider
    });
    store.put('tickets', {
      ...prep,
      goalRunId: plan.id,
      goalFinal: false,
      goalPreparation: true,
      goalGraph: true,
      status: 'ready',
      dependencies: ticket.dependencies,
      goalPosition: { index: total - 1, total, next: ticket.title }
    });
    const updated = {
      ...ticket,
      dependencies: [prep.id],
      requirements: goalDraft(proposal.tickets.at(-1), true, project).requirements.trim(),
      goalPosition: { index: total, total, next: null },
      updatedAt: now()
    };
    store.put('tickets', updated);
    store.put('queue', { ...job, ...sign(updated), approval: null, updatedAt: now() });
    const next = enqueue({ ticketId: prep.id, mode: 'continue', accessMode: 'inherit' });
    store.put('queue', { ...next, missionId: mission.runId });
    const ticketIds = [...ids.slice(0, -1), prep.id, ticket.id];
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
