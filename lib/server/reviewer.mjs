import { fundObjective } from '../project-allowance.mjs';
import { paidReviewer, reviewSettings } from '../code-review.mjs';
import { subscriptionOnly } from '../mission-budget.mjs';
import { capabilities, meteredProviders, supportsBoundedApi, workerProviders } from '../providers.mjs';
import { fail } from '../store.mjs';

function subscription(allowed, preference = 'auto') {
  return workerProviders.find(
    id =>
      capabilities(id).billing === 'subscription' &&
      capabilities(id).localFiles &&
      (preference === 'auto' || preference === id) &&
      allowed.includes(id)
  );
}

function paidAllowed(app, ticket, purpose) {
  if (!ticket) return true;
  const mission = app.autopilot?.status(ticket.projectId);
  return (
    !ticket.goalRunId &&
    !subscriptionOnly(mission, ticket.id) &&
    !(purpose === 'guidance' && ticket.guidance?.missionId)
  );
}

function choiceHint(allowed) {
  const names = allowed.filter(id => meteredProviders.includes(id)).map(id => capabilities(id).label);
  return names.length
    ? 'Choose ' + names.join(' or ') + ' as the reviewer for this Space in Spending controls and confirm its prices.'
    : 'Allow a provider in Connections.';
}

function checkConnection(connection, provider) {
  const check = connection.publicStatus(provider).lastCheck;
  if (check && (!check.ok || check.creditAvailable === false))
    throw fail('Check the selected API key and available credit in Connections before spending.', 409);
}

// An existing project's saved goal cannot consent to a new recipient.
function checkObjectiveRoute(store, ticket, config, purpose) {
  if (!ticket?.objectiveId) return;
  const row = store.get('local_settings', ticket.objectiveId);
  if (
    !config.enabled ||
    row.provider !== config.provider ||
    row.projectId !== ticket.projectId ||
    row.workspace !== ticket.workspace ||
    row.grantId !== ticket.objectiveGrant ||
    (purpose === 'decision' && row.grantId && !config.allowPaidDecisions)
  )
    throw fail('This goal requires its original reviewer and applicable decision permission.', 409);
}

// Refresh prices before picking a route. The caller invokes the resulting
// function synchronously just before storing the run, so concurrent chats
// cannot both reserve the last dollars of the same allowance.
export async function prepareReviewer(app, { project, ticket = null, prompt, purpose }) {
  const { store, billing, allowedProviders, settings, providers, refreshRate } = app;
  const config = reviewSettings(store, project.workspace);
  checkObjectiveRoute(store, ticket, config, purpose);
  if (purpose === 'review' && !config.enabled) throw fail('Independent review is disabled for this Space.', 409);
  const allowed = allowedProviders(project.workspace);
  const paid = paidReviewer(config.provider);
  const label = capabilities(paid).label;
  const current = provider => {
    if (
      store.get('projects', project.id).workspace !== project.workspace ||
      !app.allowedProviders(project.workspace).includes(provider) ||
      JSON.stringify(reviewSettings(store, project.workspace)) !== JSON.stringify(config)
    )
      throw fail('The Space or review settings changed while choosing a provider.', 409);
  };
  let fallback = '';
  if (config.provider === 'auto' || config.provider === paid) {
    if (!allowed.includes(paid)) fallback = label + ' is not allowed in this Space.';
    else if (!paidAllowed(app, ticket, purpose)) fallback = 'This task requires a subscription worker.';
    else {
      const connection = await settings;
      const { enabled, apiKey, model } = connection.privateConfig(paid);
      if (enabled && apiKey && model) {
        const confirm = () => {
          current(paid);
          checkConnection(connection, paid);
          const credentials = connection.privateConfig(paid);
          if (
            !credentials.enabled ||
            credentials.model !== model ||
            credentials.apiKey !== apiKey ||
            !paidAllowed(app, ticket, purpose)
          )
            throw fail('The connection or mission changed while choosing a provider.', 409);
          const reservation = ticket
            ? billing.reviewReservation({ model, prompt, ticket, allowanceUsd: config.deepseekMaxUsdPerTicket })
            : billing.chatReservation({
                model,
                prompt,
                projectId: project.id,
                allowanceUsd: config.chatMaxUsdPerProjectDay
              });
          if (!reservation)
            throw fail(
              ticket
                ? 'The automatic review allowance for this ticket is used up.'
                : 'Today’s Ask Peyton allowance for this project is used up.',
              409
            );
          const bill = ticket?.objectiveGrant
            ? fundObjective(store, project.id, ticket.objectiveGrant, paid, connection.publicStatus(paid), reservation)
            : reservation;
          return { provider: paid, model, credentials, reservation: bill, fallback: '' };
        };
        try {
          await refreshRate(paid, model);
          confirm();
          return confirm;
        } catch (error) {
          fallback = error.message;
        }
      } else fallback = label + ' is not connected.';
    }
    // A named reviewer is a routing boundary, even when subscription access is available.
    if (config.provider !== 'auto') throw fail('The selected reviewer is unavailable. ' + fallback, 409);
  }
  const provider = subscription(allowed, config.provider);
  const worker = provider && providers.get(provider);
  if (worker && (!worker.readiness || (await worker.readiness()).available))
    return () => {
      current(provider);
      return { provider, model: '', credentials: null, reservation: null, fallback };
    };
  if (config.provider !== 'auto')
    throw fail('The selected reviewer is unavailable. Check workspace access and subscription sign-in.', 409);
  throw fail('No provider is available. ' + fallback + ' ' + choiceHint(allowed), 409);
}

// Only the in-process decision pump can request this route. Ordinary HTTP
// starts still need the exact per-call quote and owner approval.
export const automaticDecisionReview = Symbol('automaticDecisionReview');

export function decisionProvider(app, ticket) {
  const project = app.store.get('projects', ticket.projectId);
  const config = reviewSettings(app.store, project.workspace);
  checkObjectiveRoute(app.store, ticket, config, 'decision');
  const allowed = app.allowedProviders(project.workspace);
  if (config.allowPaidDecisions) {
    if (
      !config.enabled ||
      !supportsBoundedApi(config.provider) ||
      !allowed.includes(config.provider) ||
      !paidAllowed(app, ticket, 'decision')
    )
      throw fail('Automatic paid decisions are unavailable for this ticket. Check the Space and mission limits.', 409);
    return config.provider;
  }
  const provider = subscription(allowed, ticket.objectiveId ? config.provider : 'auto');
  if (!provider)
    throw fail(
      'Select a permitted provider for this review or enable automatic paid decisions in this Space. ' +
        choiceHint(allowed),
      409
    );
  return provider;
}

export function reserveDecision(app, ticket, run, prompt, connection, credentials) {
  if (
    run.type !== 'decision' ||
    run.allowEdits ||
    run.provider !== decisionProvider(app, ticket) ||
    !supportsBoundedApi(run.provider)
  )
    throw fail('Automatic decision permission changed before dispatch.', 409);
  const current = connection.privateConfig(run.provider);
  checkConnection(connection, run.provider);
  if (!current.enabled || !current.apiKey || current.apiKey !== credentials.apiKey || current.model !== run.model)
    throw fail('The decision provider connection changed before dispatch.', 409);
  const project = app.store.get('projects', ticket.projectId);
  const config = reviewSettings(app.store, project.workspace);
  const reservation = app.billing.reviewReservation({
    model: run.model,
    prompt,
    ticket,
    allowanceUsd: config.deepseekMaxUsdPerTicket
  });
  if (!reservation) throw fail('The automatic review allowance for this ticket is used up.', 409);
  return ticket.objectiveGrant
    ? fundObjective(
        app.store,
        project.id,
        ticket.objectiveGrant,
        run.provider,
        connection.publicStatus(run.provider),
        reservation
      )
    : reservation;
}
