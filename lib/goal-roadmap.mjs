import { goalExecution } from './goal-replan.mjs';
import { verifiedForDependents } from './autonomy.mjs';
import { goalTicketLimit } from './goal-plan.mjs';
import { reviewUnresolved } from './ticket-state.mjs';
import { hasWorkspace } from './ticket-folder.mjs';

// The importer guarantees topological order and a single delivery sink.
// End each stream at a split, join or five-ticket checkpoint. These are
// reporting milestones only. They never add dependencies to the plan.
export function goalRoadmap(tickets, weight = new Map()) {
  if (!tickets.length || tickets.length > goalTicketLimit) return null;
  const children = new Map();
  for (const ticket of tickets) {
    if (!ticket?.id || children.has(ticket.id) || !Array.isArray(ticket.dependencies)) return null;
    const parents = new Set(ticket.dependencies);
    if (parents.size !== ticket.dependencies.length) return null;
    for (const parent of parents) {
      if (!children.has(parent)) return null;
      children.get(parent).push(ticket.id);
    }
    children.set(ticket.id, []);
  }
  const tails = new Map();
  const milestones = [];
  for (const { id, dependencies } of tickets) {
    const degree = children.get(id).length;
    if (!degree && id !== tickets.at(-1).id) return null;
    const epics = dependencies.map(parent => tails.get(parent)).filter(Boolean);
    const stream = epics[0] ?? [];
    if (degree !== 1 || dependencies.length > 1 || stream.length >= 4) milestones.push({ checkpoint: id, epics });
    else tails.set(id, [...stream, id]);
  }
  // Estimate work in remaining tickets. Keep the first successor on ties.
  const paths = new Map();
  for (const { id } of tickets.toReversed()) {
    let next = null;
    const cost = weight.get(id) ?? 1;
    let remaining = cost;
    for (const child of children.get(id)) {
      const length = paths.get(child).remaining + cost;
      if (length > remaining) {
        remaining = length;
        next = child;
      }
    }
    paths.set(id, { id, remaining, next });
  }
  return { milestones, paths: tickets.map(t => paths.get(t.id)) };
}

export function verifiedGoalInput(ticket, projectId, goalRunId) {
  return (
    !!goalRunId &&
    ticket.goalRunId === goalRunId &&
    ticket.goalGraph === true &&
    ticket.projectId === projectId &&
    hasWorkspace(ticket) &&
    verifiedForDependents(ticket)
  );
}

// Compute verified ancestry once even when many branches converge.
export function verifiedGoalAncestors(mission, byId, includeLegacy = false) {
  const verified = new Set();
  for (const id of mission.ticketIds) {
    const ticket = byId.get(id);
    if (
      ticket &&
      Array.isArray(ticket.dependencies) &&
      Array.isArray(ticket.phases) &&
      Array.isArray(ticket.questions) &&
      (includeLegacy && !ticket.goalGraph
        ? verifiedForDependents(ticket)
        : verifiedGoalInput(ticket, mission.projectId, mission.goalRunId)) &&
      ticket.dependencies.every(parent => verified.has(parent))
    )
      verified.add(id);
  }
  return verified;
}

// Only move fresh, ready tickets within this mission's existing queue
// positions. Checks and repairs keep priority. Every fourth first start
// uses FIFO, counted from durable job history so restarts don't reset it.
export function prioritizeGoalJobs(runnable, jobs, tickets, missionFor, first) {
  const groups = new Map();
  const deferred = new Set();
  for (const [index, job] of runnable.entries()) {
    if (
      !job.missionId ||
      job.runIds?.length ||
      job.pauseRequested ||
      job.manualPause ||
      !tickets.get(job.ticketId)?.goalGraph ||
      first(job) !== 1
    )
      continue;
    if (!groups.has(job.projectId)) groups.set(job.projectId, []);
    groups.get(job.projectId).push(index);
  }
  for (const [projectId, positions] of groups) {
    const mission = missionFor(projectId);
    if (mission?.status !== 'running' || !mission.goalRunId || !Array.isArray(mission.roadmap?.paths)) continue;
    const started = jobs.filter(j => j.projectId === projectId && j.missionId === mission.runId && j.runIds?.length);
    const verified = verifiedGoalAncestors(mission, tickets);
    const plan = mission.ticketIds.map(id => tickets.get(id));
    if (plan.some(t => !t || !Array.isArray(t.dependencies))) continue;
    const { weight, contained } = goalExecution(mission, plan, new Map(started.map(j => [j.ticketId, j])), verified);
    const roadmap = weight.size ? goalRoadmap(plan, weight) : mission.roadmap;
    if (!roadmap) continue;
    const depth = new Map(roadmap.paths.map(path => [path.id, path.remaining]));
    const slots = positions.filter(index => {
      const job = runnable[index];
      const ticket = tickets.get(job.ticketId);
      return (
        job.missionId === mission.runId &&
        ticket.goalRunId === mission.goalRunId &&
        depth.has(ticket.id) &&
        ticket.dependencies.every(id => verified.has(id))
      );
    });
    if (contained) {
      for (const index of slots) deferred.add(runnable[index].id);
      continue;
    }
    if (started.length % 4 === 3) continue;
    const ordered = slots.map(index => runnable[index]).sort((a, b) => depth.get(b.ticketId) - depth.get(a.ticketId));
    slots.forEach((index, i) => {
      runnable[index] = ordered[i];
    });
  }
  return deferred;
}

// Derive live status from durable tickets and jobs. Historical imports
// predate the roadmap, so the state API can reconstruct one without writes.
export function goalMissions(missions, tickets, queue, paused) {
  const byId = new Map(tickets.map(ticket => [ticket.id, ticket]));
  const jobs = new Map(queue.map(job => [job.ticketId, job]));
  return missions.map(mission => {
    if (!mission.goalRunId || !Array.isArray(mission.ticketIds)) return mission;
    const plan = mission.ticketIds.map(id => byId.get(id));
    if (plan.some(t => !t || t.goalRunId !== mission.goalRunId || t.projectId !== mission.projectId)) return mission;
    const verified = verifiedGoalAncestors(mission, byId, true);
    if (plan.some(t => !Array.isArray(t.dependencies))) return mission;
    const { weight, replans, contained } = goalExecution(mission, plan, jobs, verified);
    const roadmap = goalRoadmap(plan, weight);
    if (!roadmap) return mission;
    const counts = { ready: 0, running: 0, waiting: 0, held: 0, verified: 0 };
    const rows = plan.map(ticket => {
      const job = jobs.get(ticket.id);
      const waitingFor = ticket.dependencies.filter(id => !verified.has(id));
      let status;
      if (verified.has(ticket.id)) status = 'verified';
      else if (!job || job.missionId !== mission.runId || mission.status !== 'running') status = 'held';
      else if (job.status === 'running') status = 'running';
      else if (
        paused ||
        job.manualPause ||
        job.pauseRequested ||
        !['queued', 'blocked'].includes(job.status) ||
        job.folderWait ||
        !ticket.phases?.some(phase => phase.status !== 'completed') ||
        ticket.questions?.some(q => !q.answer) ||
        reviewUnresolved(ticket) ||
        (ticket.condition &&
          !['checks_pending', 'review_pending', 'checks_failed', 'review_changes'].includes(ticket.condition)) ||
        ticket.executionBlocker ||
        ticket.loopGuard
      )
        status = 'held';
      else status = waitingFor.length || (contained && !job.runIds?.length) ? 'waiting' : 'ready';
      counts[status]++;
      let reason;
      if (status === 'waiting' && !waitingFor.length) reason = 'Waiting for active repairs';
      if (status === 'held' && mission.status === 'running' && job && job.missionId === mission.runId) {
        if (paused) reason = 'Queue paused';
        else if (job.manualPause || job.pauseRequested) reason = 'Ticket paused';
        else if (job.status === 'paused' || job.folderWait) reason = job.reason;
      }
      return { id: ticket.id, status, waitingFor, ...(reason ? { reason } : {}) };
    });
    const paths = new Map(roadmap.paths.map(path => [path.id, path]));
    const longest = roadmap.paths.filter(path => !verified.has(path.id)).sort((a, b) => b.remaining - a.remaining)[0];
    const criticalPath = [];
    for (let path = longest; path; path = paths.get(path.next)) criticalPath.push(path.id);
    const milestones = roadmap.milestones.map(({ checkpoint, epics }) => {
      const ids = [...epics.flat(), checkpoint];
      return { verified: ids.filter(id => verified.has(id)).length, total: ids.length };
    });
    return { ...mission, roadmap, progress: { counts, rows, criticalPath, milestones, replans, contained } };
  });
}
