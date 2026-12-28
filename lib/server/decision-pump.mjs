import { reuseEvidence } from './reuse-evidence.mjs';
import { pumpTrial } from '../evidence-mission.mjs';
import { nativeObstacle } from '../native-recovery.mjs';
import { turnAllowance, recoveryAllowed } from '../mission-budget.mjs';
import { dispatchBlockers, automaticDecision, decisionContinues } from '../autonomy.mjs';
import { planUnchanged, planChangedReason, continuationSignature } from '../queue.mjs';
import { now } from '../store.mjs';
import { automaticDecisionReview, decisionProvider } from './reviewer.mjs';
import { capabilities } from '../providers.mjs';
import { reviewUnresolved } from '../ticket-state.mjs';
import { capabilityRecoveryKey } from '../verification.mjs';
import { peytonRunsIt } from '../execution-result.mjs';
import { ticketView } from '../ticket-folder.mjs';
import { isWorkBusy } from '../work-busy.mjs';
import { connectorAccess } from '../app-connector.mjs';
export { peytonRunsIt };

// Background loop that starts pending decision reviews and app-owned recovery checks.

export const couldNotRecover = 'Peyton could not run its own checks for this ticket:';

export function createDecisionPump(app) {
  const { hasActive, store, startVerification, startRun } = app;
  app.recoveryScans = new Map();
  let scanned = { version: -1, nextAt: 0 };
  async function pumpDecisionReviews() {
    if (app.closing || app.reviewPumping || hasActive() || app.maintenance || app.writesInFlight) return;
    // This runs every 250 ms. Skip the scan while nothing in the store has
    // changed and no pending review has become due. A slower periodic rescan
    // covers recovery keys that depend on project files rather than records.
    const startedAt = Date.now();
    if (store.version() === scanned.version && startedAt < scanned.nextAt) return;
    let nextAt = startedAt + 5000;
    app.reviewPumping = true;
    try {
      const trial = store
        .all('local_settings')
        .find(m => m.id.startsWith('autopilot:') && m.status === 'running' && m.trial);
      if (trial) {
        await pumpTrial(app, trial);
        return;
      }
      if (await app.appChecks?.pump()) return;
      if (!app.queue.preferences().paused) {
        const pending = app.queue
          .list()
          .filter(
            j =>
              j.status === 'paused' &&
              j.mode === 'continue' &&
              !j.pauseRequested &&
              /^(?:Blocked on Peyton:|Peyton restarted\.)/.test(j.reason ?? '')
          );
        for (const job of pending) {
          const ticket = store.get('tickets', job.ticketId),
            project = store.get('projects', ticket.projectId),
            blocker = ticket.executionBlocker;
          // A plan edit while paused means Peyton must not recover on its own any more.
          // Say so on the entry, rather than leaving the old blocker text in place.
          if (job.manualPause || ticket.condition === 'interrupted' || ticket.loopGuard || job.waitingOn === 'failure')
            continue;
          if (!planUnchanged(job, ticket, project)) {
            store.put('queue', { ...job, reason: planChangedReason, updatedAt: now() });
            continue;
          }
          if (project.autonomy === 'L4' && blocker && nativeObstacle(project, ticket)) continue;
          if (
            ticket.status === 'done' ||
            (ticket.appConnector && ticket.appConnector.status !== 'passed') ||
            connectorAccess(project, ticket)?.state === 'adapter-blocked' ||
            !blocker ||
            blocker.phaseId !== ticket.phases.find(p => p.status !== 'completed')?.id ||
            blocker.revision !== ticket.revision ||
            ticket.phases.find(p => p.status !== 'completed')?.assignment?.provider === 'manual' ||
            !peytonRunsIt(blocker) ||
            blocker.owner !== 'peyton' ||
            ticket.questions.some(q => !q.answer) ||
            reviewUnresolved(ticket) ||
            (ticket.liveConfirmation &&
              ['awaiting_confirmation', 'artifact_unavailable', 'confirmed'].includes(
                ticket.liveConfirmation.status
              )) ||
            job.accessMode === 'read-only' ||
            dispatchBlockers(ticket, store.all('tickets'), project).length
          )
            continue;
          // Key on the folder the ticket works in (its own copy when the project uses separate working
          // copies), exactly as startVerification does, or the two never agree once the worker edits.
          const key = await capabilityRecoveryKey(ticketView(project, ticket), ticket).catch(() => null);
          if (!key || ticket.capabilityRecoveryAttempts?.some(a => a.key === key)) continue;
          const mission = app.autopilot?.status(project.id);
          if (
            job.manualPause ||
            app.queue.preferences().paused ||
            (mission && !recoveryAllowed(mission, project, ticket.id, store.all('runs')))
          )
            continue;
          let run;
          try {
            if (await reuseEvidence(app, project, ticket, job, key, mission)) return;
            run = await startVerification({
              ticketId: ticket.id,
              queueId: job.id,
              queueVersion: job.updatedAt,
              recoveryOf: blocker.runId,
              recoveryKey: key
            });
          } catch (error) {
            if (isWorkBusy(error)) return;
            // Never let one ticket's recovery stall the pump (decision reviews and guidance run after it):
            // say why on the entry, which also stops it matching here again.
            const fresh = store.get('queue', job.id);
            if (fresh.updatedAt === job.updatedAt && fresh.status === 'paused')
              store.put('queue', {
                ...fresh,
                reason: `${couldNotRecover} ${String(error.message).slice(0, 500)}`,
                waitingOn: 'owner',
                updatedAt: now()
              });
            continue;
          }
          store.put('queue', {
            ...store.get('queue', job.id),
            status: 'running',
            reason: 'Peyton is running isolated native checks to recover this phase.',
            activeRunId: run.id,
            runIds: [...job.runIds, run.id],
            updatedAt: now()
          });
          return;
        }
        app.recoveryScans = new Map(pending.map(j => [j.id, j.updatedAt]));
        app.autopilot?.kick();
      }
      // Routine continuation belongs to Peyton at L1 and above. Recheck the
      // current mission and exact permission scope inside the resolution too.
      for (const ticket of store.all('tickets')) {
        const review = ticket.decisionReviews?.find(review => review.status === 'ready');
        if (!review || review.autoApplyFailed || !app.canApplyDecisionAutomatically(ticket, review)) continue;
        try {
          await app.resolveDecisionReview(ticket.id, review.id, { resolution: 'approve', automatic: true });
        } catch (error) {
          if (isWorkBusy(error)) break;
          const fresh = store.get('tickets', ticket.id),
            item = fresh.decisionReviews.find(item => item.id === review.id);
          if (item?.status === 'ready') {
            item.autoApplyFailed = String(error.message).slice(0, 1000);
            store.put('tickets', fresh);
          }
        }
      }
      for (const ticket of store.all('tickets')) {
        const review = ticket.decisionReviews?.find(review => review.status === 'pending');
        if (review) {
          const mission = app.autopilot?.status(ticket.projectId);
          if (mission?.ownerStopped && mission.ticketIds.includes(ticket.id) && review.createdAt <= mission.stoppedAt)
            continue;
          if (mission?.limits?.ticketTokens && turnAllowance(mission, store.all('runs'), ticket.id, false) === 0)
            continue;
          if (
            mission?.scoped &&
            (mission.status === 'running' || mission.stopKind === 'waiting') &&
            (!mission.ticketIds.includes(ticket.id) || mission.preflightHolds?.some(h => h.ticketId === ticket.id))
          )
            continue;
        }
        if (review && Date.parse(review.eligibleAt) > Date.now())
          nextAt = Math.min(nextAt, Date.parse(review.eligibleAt));
        if (
          !review ||
          Date.parse(review.eligibleAt) > Date.now() ||
          (review.waitForAnswers && ticket.questions.some(q => !q.answer))
        )
          continue;
        try {
          const provider = decisionProvider(app, ticket);
          await startRun({
            type: 'decision',
            ticketId: ticket.id,
            decisionReviewId: review.id,
            provider,
            [automaticDecisionReview]: capabilities(provider).billing === 'metered',
            effort: capabilities(provider).reasoningEffort ? 'low' : 'none',
            allowEdits: false
          });
          break;
        } catch (error) {
          if (isWorkBusy(error)) break;
          const fresh = store.get('tickets', ticket.id),
            item = fresh.decisionReviews.find(item => item.id === review.id);
          if (item.status === 'pending') {
            item.status = 'awaiting_provider';
            item.error = String(error.message).slice(0, 1000);
            store.put('tickets', { ...fresh, updatedAt: now() });
          }
        }
      }
      // Ticket guidance: notice struggling tickets and start one requested guidance call while nothing else runs.
      if (!hasActive() && !app.maintenance) await app.pumpGuidance?.();
      scanned = { version: store.version(), nextAt };
    } finally {
      app.reviewPumping = false;
    }
  }
  function kickDecisionReviews() {
    if (!app.closing)
      setImmediate(() => pumpDecisionReviews().catch(error => console.error('Decision review:', error.message)));
  }
  app.canApplyDecisionAutomatically = (ticket, review) => {
    const job = app.queue.current(ticket.id),
      project = store.get('projects', ticket.projectId);
    if (
      decisionContinues(ticket, review) &&
      job &&
      !planUnchanged(job, ticket, project) &&
      job.continuationSignature !== continuationSignature(ticket, project)
    )
      return false;
    const mission = store.all('local_settings').find(item => item.id === `autopilot:${ticket.projectId}`);
    if (mission?.scoped && !recoveryAllowed(mission, project, ticket.id, store.all('runs'))) return false;
    return automaticDecision({
      project,
      ticket,
      review,
      job,
      mission,
      paused: app.queue.preferences().paused,
      runs: store.all('runs')
    });
  };
  return { pumpDecisionReviews, kickDecisionReviews };
}
