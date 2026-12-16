import { dispatchBlockers } from './autonomy.mjs';
import { reviewUnresolved } from './ticket-state.mjs';
import { folderHolder, planChangedReason, planUnchanged } from './queue.mjs';
import { checksAfterBuild, verificationPhase } from './verification.mjs';
import { meteredProviders } from './providers.mjs';
import { nativeObstacle, nativeRequest } from './native-recovery.mjs';
import { connectorBlocksWork } from './app-connector.mjs';
import { activeSigning } from './code-signing.mjs';

export function missionReadiness(app, project) {
  const { store, queue } = app;
  const tickets = store.all('tickets'),
    projects = store.all('projects');
  const open = tickets.filter(t => t.projectId === project.id && t.status !== 'done');
  const plan = [project.updatedAt, ...open.map(t => [t.id, t.updatedAt])];
  const rows = open.map(ticket => {
    const phase = ticket.phases.find(p => p.status !== 'completed'),
      job = queue.current(ticket.id);
    const provider = phase?.assignment?.provider || ticket.provider;
    const local = verificationPhase(project, phase, ticket) || checksAfterBuild(project, phase, ticket);
    const verification = local
      ? [
          project.testProfile.native ? 'Native check' : 'Project checks',
          activeSigning(project) ? 'signed' : '',
          project.testProfile.browser ? 'browser' : ''
        ]
          .filter(Boolean)
          .join(' · ')
      : 'Worker evidence';
    const row = (status, reason, evidenceOnly = false) => ({
      ticketId: ticket.id,
      title: ticket.title,
      status,
      reason,
      verification,
      evidenceOnly,
      queueVersion: job?.updatedAt ?? null
    });
    if (!phase) return row('review', 'Final acceptance stays with you.');
    if (job?.manualPause || job?.pauseRequested || job?.appConnectorOnly || (job && job.mode !== 'continue'))
      return row('held', 'Keep the existing queue hold.');
    if (
      ticket.condition === 'interrupted' ||
      ticket.condition === 'workflow_loop' ||
      ticket.loopGuard ||
      job?.waitingOn === 'failure' ||
      /^Peyton restarted\./.test(job?.reason ?? '')
    )
      return row('held', 'Inspect the previous attempt before resuming.');
    if (ticket.questions.some(q => !q.answer) || reviewUnresolved(ticket))
      return row('owner', 'Resolve the open questions or decision review.');
    if (ticket.liveConfirmation || ticket.appConnector || connectorBlocksWork(project, ticket))
      return row('held', 'Check the live confirmation or exact app permission.');
    if (provider === 'manual') return row('owner', 'Complete the manual phase.');
    const deps = dispatchBlockers(ticket, tickets, project);
    const holder = folderHolder(ticket, project, tickets, projects);
    if (deps.length || holder)
      return row('waiting', 'Waiting for ' + [...deps, ...(holder ? [holder] : [])].map(t => t.title).join(', ') + '.');
    if (job?.status === 'awaiting_approval') return row('owner', 'Review the paid phase estimate.');
    if (
      job?.status === 'paused' &&
      !job.autopilotPaused &&
      job.reason !== planChangedReason &&
      !/^Blocked on Peyton:/.test(job.reason ?? '')
    )
      return row('held', job.reason || 'Review the queue hold.');
    const blocker = ticket.executionBlocker;
    if (blocker) {
      const reason = nativeObstacle(project, ticket);
      if (reason) return row('held', reason);
      if (
        !blocker.runId ||
        blocker.revision !== ticket.revision ||
        blocker.phaseId !== phase.id ||
        job?.accessMode === 'read-only'
      )
        return row('held', 'Check the blocker against the current phase and access.');
      const copy = ticket.workCopy;
      const trial =
        project.autonomy === 'L4' &&
        project.isolation === 'ticket' &&
        copy?.status === 'active' &&
        copy.folder === project.path &&
        copy.path &&
        copy.path !== project.path &&
        job?.status === 'paused' &&
        job.accessMode === 'inherit' &&
        !phase.checksPending &&
        !phase.reviewPending;
      return row(
        'recovery',
        'Run local native verification. ' + nativeRequest(blocker).files.join(', '),
        Boolean(trial)
      );
    }
    if (
      local &&
      (job?.accessMode === 'read-only' ||
        project.folderAccess?.mode !== 'read-write' ||
        project.folderAccess.path !== project.path)
    )
      return row('owner', 'Approve folder access for verification outputs.');
    if (
      !verificationPhase(project, phase, ticket) &&
      provider &&
      !app.allowedProviders(project.workspace).includes(provider)
    )
      return row('held', 'Choose a worker allowed in this space.');
    if (meteredProviders.includes(provider)) return row('owner', 'Approve the paid phase estimate before dispatch.');
    return row('ready', phase.name + (job && !planUnchanged(job, ticket, project) ? ' · Review changed plan' : ''));
  });
  return { rows, plan, paused: queue.preferences().paused, busy: app.hasActive() };
}
