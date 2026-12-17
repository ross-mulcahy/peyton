import { passingChecks } from '../verification.mjs';
import { sameCheck, reusableImages } from '../native-evidence.mjs';
import { recoveryAllowed } from '../mission-budget.mjs';
import { ticketView } from '../ticket-folder.mjs';
import { now } from '../store.mjs';
import { dispatchBlockers } from '../autonomy.mjs';

// A missing attachment request can be answered without re-running the app.
// Consume the same bounded attempt that a native retry would have used.
export async function reuseEvidence(app, project, ticket, job, key, mission) {
  if (
    project.autonomy !== 'L4' ||
    !mission?.ticketIds?.includes(ticket.id) ||
    mission.trial ||
    ticket.executionBlocker?.request ||
    job.accessMode !== 'inherit'
  )
    return false;
  const { store, queue } = app;
  const view = ticketView(project, ticket);
  const runs = store.where('runs', 'ticketId', ticket.id);
  const checks = await passingChecks(view, ticket, runs);
  const prior = runs.find(r => r.id === checks?.runId);
  if (!sameCheck(prior, view, ticket)) return false;
  const images = await reusableImages(app.dataDir, prior, ticket.executionBlocker);
  if (!images.length) return false;
  if ((await passingChecks(view, ticket, store.where('runs', 'ticketId', ticket.id)))?.runId !== prior.id) return true;
  const fresh = app.autopilot.status(project.id);
  if (
    app.closing ||
    app.maintenance ||
    app.hasActive() ||
    queue.preferences().paused ||
    fresh?.runId !== mission.runId ||
    !recoveryAllowed(fresh, project, ticket.id, store.all('runs')) ||
    JSON.stringify(store.get('queue', job.id)) !== JSON.stringify(job) ||
    JSON.stringify(store.get('tickets', ticket.id)) !== JSON.stringify(ticket) ||
    JSON.stringify(store.get('projects', project.id)) !== JSON.stringify(project) ||
    dispatchBlockers(ticket, store.all('tickets'), project).length
  )
    return true;
  const at = now();
  store.atomic(() => {
    const next = {
      ...ticket,
      condition: '',
      status: 'ready',
      updatedAt: at,
      nativeHandoff: { runId: prior.id, blocker: ticket.executionBlocker },
      capabilityRecoveryAttempts: [
        ...(ticket.capabilityRecoveryAttempts ?? []).slice(-7),
        { key, runId: prior.id, sourceRunId: ticket.executionBlocker.runId, status: 'reused', at }
      ]
    };
    delete next.executionBlocker;
    store.put('tickets', next);
    store.put('queue', {
      ...job,
      status: 'queued',
      reason: '',
      waitingOn: null,
      activeRunId: null,
      approval: null,
      updatedAt: at
    });
    store.put('local_settings', {
      ...fresh,
      updatedAt: at,
      recoveries: [...(fresh.recoveries ?? []), { ticketId: ticket.id, runId: prior.id, at, kind: 'saved-evidence' }]
    });
  });
  app.autopilot.resumeAfterOwner(project.id, ticket.id);
  queue.kick();
  return true;
}
