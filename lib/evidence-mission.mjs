import { missionReadiness } from './mission-readiness.mjs';
import { recoveryAllowed } from './mission-budget.mjs';
import { capabilityRecoveryKey } from './verification.mjs';
import { ticketView } from './ticket-folder.mjs';
import { isWorkBusy } from './work-busy.mjs';
import { fail } from './store.mjs';

// A trial borrows a held ticket for one local check. Leave its queue entry
// paused throughout, including across a crash or a failed launch.
export function trialScope(app, project, limits) {
  if (limits.evidenceTicketId === undefined) return null;
  const { plan, rows } = missionReadiness(app, project);
  const row = rows.find(r => r.ticketId === limits.evidenceTicketId);
  if (
    !row?.evidenceOnly ||
    JSON.stringify(limits.plan) !== JSON.stringify(plan) ||
    row.queueVersion !== limits.queueVersion
  )
    throw fail('Review current mission readiness before running this local check.', 409);
  return {
    ticketId: row.ticketId,
    jobId: app.queue.current(row.ticketId).id,
    queueVersion: row.queueVersion,
    ticketVersion: app.store.get('tickets', row.ticketId).updatedAt,
    projectVersion: project.updatedAt
  };
}

export async function pumpTrial(app, mission) {
  const { store, queue, autopilot } = app;
  const { ticketId, jobId, queueVersion, projectVersion, ticketVersion } = mission.trial;
  const projectId = mission.projectId;
  const stop = reason => {
    const current = autopilot.status(projectId);
    if (current.runId === mission.runId && current.status === 'running') autopilot.stop(projectId, reason);
  };
  try {
    autopilot.check(projectId);
    if (autopilot.status(projectId).status !== 'running' || queue.preferences().paused) return;
    const project = store.get('projects', projectId),
      ticket = store.get('tickets', ticketId);
    if (store.where('runs', 'ticketId', ticketId).some(r => r.evidenceMissionId === mission.runId)) return;
    if (
      project.updatedAt !== projectVersion ||
      ticket.updatedAt !== ticketVersion ||
      queue.current(ticketId)?.id !== jobId ||
      queue.current(ticketId).updatedAt !== queueVersion ||
      !missionReadiness(app, project).rows.some(row => row.ticketId === ticketId && row.evidenceOnly) ||
      !recoveryAllowed(mission, project, ticketId, store.all('runs'))
    )
      return stop('Local check scope changed. Review readiness again.');
    const key = await capabilityRecoveryKey(ticketView(project, ticket), ticket);
    if (!key || ticket.capabilityRecoveryAttempts?.some(a => a.key === key))
      return stop('No new native check is available for this source and evidence request.');
    if (queue.preferences().paused || app.closing || app.maintenance) return;
    if (
      store.get('tickets', ticketId).updatedAt !== ticketVersion ||
      store.get('projects', projectId).updatedAt !== projectVersion
    )
      return stop('The evidence request changed.');
    await app.startVerification({
      ticketId,
      queueId: jobId,
      queueVersion,
      recoveryOf: ticket.executionBlocker.runId,
      recoveryKey: key,
      evidenceMissionId: mission.runId
    });
  } catch (error) {
    if (!isWorkBusy(error)) stop('Local check could not start. ' + String(error.message).slice(0, 400));
  }
}
