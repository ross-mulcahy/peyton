import { replanFor } from '../replanning.mjs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { subscriptionOnly, guidanceBudget } from '../mission-budget.mjs';
import { reviewSettings } from '../code-review.mjs';
import { learningLedger } from '../learning-ledger.mjs';
import { capabilities } from '../providers.mjs';
import { fail, id, now } from '../store.mjs';
import { ticketBaseline } from '../ticket-state.mjs';
import {
  REJECTION_LIMIT,
  currentRejections,
  guidancePrompt,
  guidanceVersion,
  troubleSignals,
  troubleSignature,
  validateGuidance
} from '../ticket-guidance.mjs';
import { maxCheckFixAttempts } from '../queue.mjs';

// Signals that start guidance on their own. A single rejection of verified work is a cause worth naming, but the
// rework plan handles the first round; guidance starts once the trouble repeats or a fix loop runs out.
const triggers = new Set(['repeated_rejections', 'fix_loop_exhausted', 'review_rounds_exhausted']);
export const isTroubled = signals => signals.some(signal => triggers.has(signal.kind));

// Ticket guidance: one small AI call that diagnoses a struggling ticket and proposes actions the owner applies.
// Peyton requests it by itself when trouble signals appear, and the owner can ask for it at any time. Nothing it
// proposes is applied without the owner's click, at every autonomy level.
export function createGuidance(app) {
  const { store, billing, settings, refreshRate, checkCodex, providers, active, dataDir, notifyUpdate, findRun } = app;
  const runsOf = ticketId =>
    store.where('runs', 'ticketId', ticketId).sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt)));
  const openJobs = ticketId =>
    app.queue.list().filter(job => job.ticketId === ticketId && !['completed', 'cancelled'].includes(job.status));

  // Cheap check before reading a ticket's runs: only tickets with repeated rejections or exhausted loops qualify.
  const mayBeTroubled = ticket =>
    ticket.status !== 'done' &&
    (currentRejections(ticket).length >= REJECTION_LIMIT ||
      (ticket.phases ?? []).some(
        p => (p.checkFailures ?? 0) > maxCheckFixAttempts || (p.reviewFailures ?? 0) > maxCheckFixAttempts
      ));

  function request(ticket, requestedBy, signals) {
    ticket.guidance = {
      id: id(),
      version: guidanceVersion,
      status: 'requested',
      requestedBy,
      revision: ticket.revision,
      signals,
      troubleSignature: troubleSignature(ticket, signals),
      runId: null,
      error: '',
      proposal: null,
      applied: [],
      createdAt: now()
    };
    ticket.updatedAt = now();
    return ticket;
  }

  /**
   * Requests guidance when the ticket's trouble is new or worse. With repeated owner rejections, the rework that
   * was just queued waits so the owner can read the guidance first.
   */
  function noteTrouble(ticketId) {
    const ticket = store.get('tickets', ticketId);
    if (ticket.goalRunId || !mayBeTroubled(ticket) || ['requested', 'running'].includes(ticket.guidance?.status))
      return null;
    const history = runsOf(ticket.id);
    // A portable backup cannot authorize automatic guidance on imported trouble.
    if (ticket.restoredAt && !history.some(r => r.startedAt > ticket.restoredAt && !r.restoredAt)) return null;
    const signals = troubleSignals(ticket, history);
    const signature = troubleSignature(ticket, signals);
    if (!isTroubled(signals) || ticket.guidance?.troubleSignature === signature) return null;
    request(ticket, 'peyton', signals);
    if (store.get('projects', ticket.projectId).autonomy === 'L4') {
      const cause = signals.find(s => triggers.has(s.kind));
      const last = runsOf(ticket.id).findLast(
        r => r.revision === ticket.revision && ['execute', 'verification', 'review'].includes(r.type)
      );
      const mission = app.autopilot?.status(ticket.projectId);
      // A progressing repair has priority over background troubleshooting.
      if (
        mission?.status === 'running' &&
        last?.missionId === mission.runId &&
        last?.postBuild &&
        openJobs(ticket.id).some(job => job.status === 'queued' || job.status === 'running')
      )
        return null;
      if (
        mission?.level === 'L4' &&
        mission.runId &&
        last?.missionId === mission.runId &&
        mission.ticketIds.includes(ticket.id)
      )
        ticket.guidance.missionId = mission.runId;
      ticket.guidance.replan = replanFor(ticket, last, cause.kind);
    }
    store.put('tickets', ticket);
    if (signals.some(s => s.kind === 'repeated_rejections'))
      for (const job of openJobs(ticket.id))
        if (job.status !== 'running')
          store.put('queue', {
            ...store.get('queue', job.id),
            status: 'paused',
            reason:
              'Paused for ticket guidance: you requested changes more than once. Read the guidance on the ticket, then apply an action or resume.',
            updatedAt: now()
          });
    return store.get('tickets', ticket.id);
  }

  // The owner's "Get guidance" button: always allowed for an open ticket, signals or not.
  function ask(ticketId) {
    return store.atomic(() => {
      const ticket = store.get('tickets', ticketId);
      if (ticket.status === 'done') throw fail('This ticket is accepted. Guidance is for open tickets.', 409);
      if (['requested', 'running'].includes(ticket.guidance?.status))
        throw fail('Peyton is already preparing guidance for this ticket.', 409);
      const signals = troubleSignals(ticket, runsOf(ticket.id));
      const saved = store.put('tickets', request(ticket, 'owner', signals));
      app.kickDecisionReviews();
      return saved;
    });
  }

  // The cheapest permitted provider: the paid reviewer as one direct call within the per-ticket automatic
  // allowance it shares with independent reviews, otherwise read-only Codex (no API cost).
  async function chooseProvider(ticket, project, prompt) {
    const config = reviewSettings(store),
      allowed = app.allowedProviders(project.workspace);
    const paid = config.provider === 'openrouter' ? 'openrouter' : 'deepseek';
    let reason = '';
    if (
      !ticket.goalRunId &&
      !ticket.guidance?.missionId &&
      !subscriptionOnly(app.autopilot?.status(project.id), ticket.id) &&
      config.provider !== 'codex' &&
      allowed.includes(paid)
    ) {
      const privateConfig = (await settings).privateConfig(paid);
      if (privateConfig.enabled && privateConfig.apiKey && privateConfig.model) {
        try {
          await refreshRate(paid, privateConfig.model);
          const reservation = billing.reviewReservation({
            model: privateConfig.model,
            prompt,
            ticket,
            allowanceUsd: config.deepseekMaxUsdPerTicket
          });
          if (reservation)
            return { provider: paid, model: privateConfig.model, credentials: privateConfig, reservation };
          reason = `The automatic ${capabilities(paid).label} allowance for this ticket is used up.`;
        } catch (error) {
          reason = error.message;
        }
      } else reason = `${capabilities(paid).label} is not connected.`;
    }
    if (allowed.includes('codex') && (await checkCodex()).available)
      return { provider: 'codex', model: '', credentials: null, reservation: null };
    throw fail(
      `No provider is available for guidance. ${reason} Connect DeepSeek or OpenRouter with confirmed prices, or allow Codex for this workspace.`.trim(),
      409
    );
  }

  async function start(ticketId) {
    const ticket = store.get('tickets', ticketId),
      project = store.get('projects', ticket.projectId),
      guidance = ticket.guidance;
    const runs = runsOf(ticket.id);
    const signals = guidance.signals?.length ? guidance.signals : troubleSignals(ticket, runs);
    const projectSignals = learningLedger({
      runs: store.where('runs', 'projectId', project.id),
      tickets: store.where('tickets', 'projectId', project.id),
      projectId: project.id
    }).signals.filter(s => s.ticketId !== ticket.id && s.kind.startsWith('owner_'));
    const prompt = guidancePrompt({ ticket, project, runs, signals, projectSignals });
    let choice, budget;
    const reserve = () =>
      guidance.missionId &&
      guidanceBudget(app.autopilot?.status(project.id), store.all('runs'), ticket.id, guidance.missionId);
    try {
      reserve();
      choice = await chooseProvider(ticket, project, prompt);
      budget = reserve();
    } catch (error) {
      const fresh = store.get('tickets', ticket.id);
      if (fresh.guidance?.id === guidance.id)
        store.put('tickets', {
          ...fresh,
          guidance: { ...fresh.guidance, status: 'unavailable', error: String(error.message).slice(0, 1000) },
          updatedAt: now()
        });
      return null;
    }
    if (app.hasActive() || store.get('tickets', ticket.id).guidance?.id !== guidance.id) return null;
    const { provider, model, credentials, reservation } = choice;
    const run = {
      id: id(),
      type: 'guidance',
      provider,
      model,
      effort: capabilities(provider).reasoningEffort && !reservation ? 'low' : 'none',
      projectId: project.id,
      ticketId: ticket.id,
      phaseId: null,
      phaseName: 'Ticket guidance',
      revision: ticket.revision,
      allowEdits: false,
      fileAccess: { mode: 'read-only' },
      status: 'running',
      startedAt: now(),
      endedAt: null,
      events: [],
      result: null,
      error: '',
      brief: '',
      imported: false,
      queueId: null,
      guidanceId: guidance.id,
      ...(budget ? { missionId: budget.missionId, tokenAllowance: budget.allowance } : {}),
      ...(reservation ? { billing: reservation } : {}),
      efficiency: {
        promptBytes: Buffer.byteLength(prompt),
        promptSha256: createHash('sha256').update(prompt).digest('hex')
      }
    };
    const controller = new AbortController();
    active.set(run.id, controller);
    store.atomic(() => {
      store.put('runs', run);
      const fresh = store.get('tickets', ticket.id);
      store.put('tickets', {
        ...fresh,
        guidance: { ...fresh.guidance, status: 'running', runId: run.id, provider, error: '' },
        updatedAt: now()
      });
    });
    const timer = setTimeout(() => controller.abort('Guidance time limit reached.'), budget?.ms ?? 300000);
    timer.unref();
    const finish = async () => {
      let proposal = null,
        error = '';
      try {
        // Guidance reads only the history in its prompt: an empty scratch folder, never the project.
        const directory = join(dataDir, 'scratch', 'guidance');
        await mkdir(directory, { recursive: true });
        const raw = await providers.get(provider).run({
          run,
          prompt,
          directory,
          credentials,
          images: [],
          artifactDir: join(dataDir, 'runs', run.id),
          signal: controller.signal,
          onEvent: event => {
            if (!controller.signal.aborted) store.appendRunEvent(run.id, { ...event, at: now() });
            if (budget && event.limitReached) controller.abort('Guidance token limit reached.');
          }
        });
        if (controller.signal.aborted) throw new Error(String(controller.signal.reason ?? 'Guidance cancelled.'));
        proposal = validateGuidance(raw);
      } catch (caught) {
        error = String(caught.message).slice(0, 4000);
      } finally {
        clearTimeout(timer);
        active.delete(run.id);
      }
      store.atomic(() => {
        store.put('runs', {
          ...store.get('runs', run.id),
          status: proposal ? 'succeeded' : controller.signal.aborted ? 'cancelled' : 'failed',
          error,
          endedAt: now(),
          ...(proposal
            ? { result: { outcome: 'completed', summary: proposal.diagnosis, deliverables: [], questions: [] } }
            : {})
        });
        store.put('runs', billing.finish(store.get('runs', run.id)));
        if (budget) app.autopilot.refreshGuidanceReport(project.id, budget.missionId);
        const fresh = store.get('tickets', ticket.id);
        if (fresh.guidance?.id !== guidance.id) return;
        const stale = fresh.revision !== ticket.revision;
        store.put('tickets', {
          ...fresh,
          guidance: {
            ...fresh.guidance,
            status: proposal ? (stale ? 'stale' : 'ready') : 'failed',
            proposal,
            error,
            readyAt: now()
          },
          updatedAt: now()
        });
      });
      notifyUpdate({
        key: `run:${run.id}:finished`,
        workspace: ticket.workspace,
        ticketId: ticket.id,
        runId: run.id,
        kind: 'attention',
        title: proposal ? 'Guidance ready for a struggling ticket' : 'Ticket guidance stopped',
        message: `${ticket.title}: ${proposal ? proposal.diagnosis : error}`.slice(0, 1000)
      });
      app.queue.onRunFinished(store.get('runs', run.id));
      app.kickDecisionReviews();
    };
    setImmediate(() => finish().catch(console.error));
    return run;
  }

  // Called from the background pump while nothing else runs: notice new trouble, then start one requested guidance.
  async function pumpGuidance() {
    for (const ticket of store.all('tickets')) if (mayBeTroubled(ticket)) noteTrouble(ticket.id);
    const next = store.all('tickets').find(t => t.guidance?.status === 'requested' && t.status !== 'done');
    if (next && !app.hasActive()) return start(next.id);
    return null;
  }

  /** Applies one proposed action: only ever called from the owner's click. */
  function apply(ticketId, guidanceId, index) {
    return store.atomic(() => {
      const ticket = store.get('tickets', ticketId),
        guidance = ticket.guidance;
      if (!guidance || guidance.id !== guidanceId || guidance.status !== 'ready' || !guidance.proposal)
        throw fail('This guidance is no longer current. Refresh the ticket.', 409);
      if (guidance.revision !== ticket.revision)
        throw fail('The ticket changed after this guidance was written. Ask for fresh guidance.', 409);
      if (ticket.status === 'done') throw fail('This ticket is already accepted.', 409);
      if (findRun(ticket.id)) throw fail('Wait for this ticket’s active run before applying guidance.', 409);
      if (!Number.isSafeInteger(index) || !guidance.proposal.actions[index])
        throw fail('Choose one of the proposed actions.');
      const action = guidance.proposal.actions[index];
      app.assertStablePrerequisite(ticket);
      const project = store.get('projects', ticket.projectId);
      const receipt = { index, kind: action.kind, at: now(), createdTicketIds: [] };
      const jobs = openJobs(ticket.id);
      if (jobs.some(job => job.status === 'running'))
        throw fail('Wait for the queued run on this ticket to finish before applying guidance.', 409);
      const revise = (title, requirements, acceptance, phases) => {
        ticket.revisionHistory = [...(ticket.revisionHistory ?? []), ticketBaseline(ticket, now(), guidance.runId)];
        ticket.title = title;
        ticket.requirements = requirements;
        ticket.acceptance = acceptance;
        ticket.phases = phases;
        ticket.revision++;
        if (ticket.liveConfirmation) ticket.liveConfirmation.status = 'awaiting_build';
        ticket.status = 'ready';
        ticket.condition = '';
        // The old plan no longer applies; the owner starts the new one from the ticket.
        for (const job of jobs)
          store.put('queue', {
            ...store.get('queue', job.id),
            status: 'cancelled',
            reason: 'Replaced by applied ticket guidance.',
            updatedAt: now()
          });
      };
      if (action.kind === 'split') {
        const [first, ...rest] = action.tickets;
        revise(first.title, first.requirements, first.acceptance, app.normalizePhases(first.phases));
        const provider = app.allowedProviders(ticket.workspace).includes(ticket.provider) ? ticket.provider : null;
        const ids = [ticket.id];
        for (const draft of rest) {
          const created = store.newTicket(project, { ...draft, provider });
          ids.push(
            store.put('tickets', {
              ...created,
              status: 'ready',
              priority: ticket.priority,
              originTicketId: ticket.id,
              originGuidanceId: guidance.id
            }).id
          );
        }
        // Each part waits for the parts it names; the original's prerequisites stay on the first part.
        action.tickets.forEach((draft, i) => {
          if (i === 0) return;
          const part = store.get('tickets', ids[i]);
          store.put('tickets', { ...part, dependencies: draft.after.map(n => ids[n]) });
        });
        // Tickets that waited for the original now wait for every part.
        for (const other of store.all('tickets'))
          if (other.id !== ticket.id && !ids.includes(other.id) && other.dependencies?.includes(ticket.id))
            store.put('tickets', {
              ...other,
              dependencies: [...new Set([...other.dependencies, ...ids.slice(1)])],
              updatedAt: now()
            });
        receipt.createdTicketIds = ids.slice(1);
      } else if (action.kind === 'sharpen') {
        const phases = ticket.phases.map(({ checkFailures, reviewFailures, checksPending, reviewPending, ...p }) => ({
          ...p,
          status: 'pending',
          evidence: ''
        }));
        revise(ticket.title, action.requirements || ticket.requirements, action.acceptance, phases);
      } else {
        for (const question of action.questions)
          ticket.questions.push({ id: id(), question, answer: '', runId: guidance.runId, createdAt: now() });
        ticket.condition = 'needs_input';
        for (const job of jobs)
          if (job.status !== 'paused')
            store.put('queue', {
              ...store.get('queue', job.id),
              status: 'paused',
              reason: 'Waiting for your answers to the guidance questions.',
              updatedAt: now()
            });
      }
      guidance.applied = [...(guidance.applied ?? []), receipt];
      // Split and sharpen start a new revision, so the rest of this guidance no longer fits the ticket.
      if (action.kind !== 'ask_samples') guidance.status = 'applied';
      ticket.updatedAt = now();
      store.put('tickets', ticket);
      app.queue.kick();
      return { ticket: store.get('tickets', ticket.id), createdTicketIds: receipt.createdTicketIds };
    });
  }

  function dismiss(ticketId, guidanceId) {
    return store.atomic(() => {
      const ticket = store.get('tickets', ticketId);
      if (ticket.guidance?.id !== guidanceId || ['requested', 'running'].includes(ticket.guidance.status))
        throw fail('This guidance is no longer current. Refresh the ticket.', 409);
      ticket.guidance = { ...ticket.guidance, status: 'dismissed', dismissedAt: now() };
      ticket.updatedAt = now();
      return store.put('tickets', ticket);
    });
  }

  return { noteTrouble, askGuidance: ask, pumpGuidance, applyGuidance: apply, dismissGuidance: dismiss };
}
