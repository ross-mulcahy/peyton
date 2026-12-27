import { dispatchCapacity } from './goal-fleet.mjs';
import { managedMissions } from './goal-membership.mjs';
import { canShareCoordinator, goalWorkerCapacity } from './goal-schedule.mjs';

// This grant can only accompany a coordinator-created follow-up.
export const portfolioRequest = Symbol('portfolioRequest');
const day = 86400000;
const tokens = 2000000;
const ceiling = 6000000;
const limits = { limit: 4, incidentLimit: 2, plannerLimit: 6 };
const age = at => Date.parse(at) || 0;

// The family reservation and the portfolio debit are the same durable
// write. Count disabled, transferred and interrupted families too. Existing
// reservations without an explicit amount cost the full legacy allowance.
export function portfolio(settings, families, now, workers = goalWorkerCapacity(), initial = 0) {
  const states = settings.filter(s => s.id.startsWith('goal-care:'));
  const recent = field => states.filter(s => s[field] && !(now - Date.parse(s[field]) >= day));
  const builds = recent('startedAt');
  const projects = initial + families.filter(r => r.state.enabled).length;
  const room = Math.max(
    0,
    ceiling -
      builds.reduce(
        (sum, s) =>
          sum +
          (Number.isInteger(s.buildTokens) && s.buildTokens >= 1000000 && s.buildTokens <= tokens
            ? s.buildTokens
            : tokens),
        0
      )
  );
  const summary = {
    ...limits,
    activeBuilds: initial + families.filter(r => r.inFlight && r.inFlight === r.state.followUpId).length,
    buildSlots: Math.min(limits.limit, workers),
    projects,
    workers,
    remaining: Math.max(0, Math.min(limits.limit - builds.length, Math.floor(room / 1000000))),
    incidentRemaining: Math.max(0, limits.incidentLimit - recent('incidentAt').length),
    plannerRemaining: Math.max(0, limits.plannerLimit - recent('roadmapAt').length)
  };
  const share = Math.max(1, Math.min(limits.limit, projects));
  function allocation(row, incident = false) {
    const s = row.state;
    const available = field => !s[field] || now - Date.parse(s[field]) >= day;
    if (row.inFlight && s.followUpId === row.inFlight && s.grant) return { ...s.grant, status: 'active' };
    if (!s.enabled) return { workers: 0, maxTokens: 0, status: 'paused' };
    const eligible = incident
      ? summary.incidentRemaining && available('incidentAt')
      : summary.remaining && available('startedAt');
    return {
      status: row.inFlight ? 'active' : eligible ? 'eligible' : 'waiting',
      workers: incident ? workers : Math.ceil(workers / share),
      maxTokens: incident ? tokens : Math.min(tokens, Math.floor(ceiling / share), room)
    };
  }
  return { summary, allocation };
}

// Production safety wins first. Rotate the least recently served family
// to the front of each lane so insertion order cannot monopolise the pool.
export function compareFamilies(a, b, incident) {
  const lane = r =>
    incident(r)
      ? 0
      : r.state.awaitingLive
        ? 1
        : r.state.symptom
          ? 2
          : r.state.backlog.some(b => b.kind === 'brief')
            ? 3
            : 4;
  const served = r => age(incident(r) ? r.state.incidentAt : r.state.startedAt);
  return (
    lane(a) - lane(b) ||
    served(a) - served(b) ||
    age(a.state.roadmapAt) - age(b.state.roadmapAt) ||
    (a.state.nextAt ?? 0) - (b.state.nextAt ?? 0)
  );
}

// A build keeps its slot across gaps between tickets. Recheck at commitment
// because host capacity can fall during source inspection. Completion of a
// previously admitted scope consumes no new slot.
export function launchedProjects(app) {
  const ids = new Set();
  for (const id of app.active?.keys() ?? []) {
    if (id.startsWith('delivery:')) continue;
    try {
      const run = app.store.get('runs', id);
      if (run?.goal && !run.featureRoadmap) ids.add(run.projectId);
    } catch {
      /* canShareCoordinator rejects unknown controllers */
    }
  }
  return ids;
}

export function portfolioBusy(app, root = null, importing = false) {
  const roots = managedMissions(app.store);
  if (!roots || roots.has(root)) return true;
  if (!importing && roots.size + launchedProjects(app).size >= Math.min(limits.limit, dispatchCapacity(app)))
    return true;
  if (!app.hasActive()) return false;
  if (!app.active?.size && !(importing && app.startingRun)) return true;
  return !canShareCoordinator(app, root, importing);
}
