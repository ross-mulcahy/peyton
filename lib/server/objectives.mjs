import { requirePrivateAccess, protectedBrief } from '../private-access.mjs';
import { allowPrivateOverlap } from '../goal-schedule.mjs';
import { isWorkBusy } from '../work-busy.mjs';
import { startAdoptedPlan, calculationReadme } from './adopted-plan.mjs';
import { roadmap, weeklyReviewAt } from '../../public/roadmap.js';
import { planningWorker, planFeatures } from '../goal-features.mjs';
import {
  weeklyPermission,
  assessRoadmap,
  saveSample,
  chooseDiscovery,
  discovery,
  nextReviewAt
} from '../private-roadmap.mjs';
import { suiteId, customerTasks, priorProduct } from '../customer-outcome.mjs';
import { exampleBinding, inheritExamples } from './example-contract.mjs';
import { verifyObjective, reviewedChain } from './delivery-evidence.mjs';
import { journeyFailure } from './site-monitor.mjs';
import { createHash } from 'node:crypto';
import { projectJourney } from './project-sites.mjs';
import { displayPreviews } from './display-previews.mjs';
import { capabilities } from '../providers.mjs';
import { reviewSettings } from '../code-review.mjs';
import { projectGrant, fundObjective } from '../project-allowance.mjs';
import { fail, id, now, text } from '../store.mjs';

// Only the local dispatcher can promote a saved goal into a planning run.
export const objectiveRequest = Symbol('submitted project goal');
const prefix = 'project-objective:';
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const rows = (store, projectId) =>
  store.where('local_settings', 'projectId', projectId).filter(x => x.id.startsWith(prefix));
const save = (store, row, change) => store.put('local_settings', { ...row, ...change, updatedAt: now() });
const changed = () => fail('The project, provider or spending agreement changed. Submit the goal again.', 409);

function authority(app, project, provider, grantId, connection) {
  const { store } = app,
    worker = capabilities(provider);
  const review = reviewSettings(store, project.workspace);
  if (
    !project.adoption ||
    project.isolation !== 'ticket' ||
    project.autonomy !== 'L3' ||
    project.folderAccess?.mode !== 'read-write' ||
    project.folderAccess.path !== project.path ||
    !project.testProfile?.enabled ||
    !project.testProfile.commands?.length ||
    !worker.localFiles ||
    !review.enabled ||
    review.provider !== provider ||
    !app.allowedProviders(project.workspace).includes(provider)
  )
    throw fail(
      'Use a writable adopted L3 project with private copies, enabled tests and the same named reviewer.',
      409
    );
  let grant = null;
  if (worker.billing === 'metered') {
    grant = projectGrant(store, project.id);
    const status = connection.publicStatus(provider);
    if (
      !worker.toolLoop ||
      !grant?.includeGoals ||
      grant.grantId !== grantId ||
      grant.provider !== provider ||
      grant.workspace !== project.workspace ||
      grant.path !== project.path ||
      grant.isolation !== project.isolation ||
      !status?.available ||
      !status.lastCheck?.ok ||
      status.lastCheck.creditAvailable === false ||
      status.lastCheck.at !== grant.checkedAt ||
      status.model !== grant.model ||
      !(Date.parse(grant.expiresAt) > Date.now()) ||
      digest(app.billing.confirmedRate(grant.model)) !== digest(grant.rate) ||
      !(review.deepseekMaxUsdPerTicket > 0)
    )
      throw changed();
  } else if (grantId !== null || worker.billing !== 'subscription') throw changed();
  return { signature: digest({ project, grant, review }), model: grant?.model ?? '' };
}

// Only a single, host-verified chain can be extended without acceptance.
// An arbitrary open ticket in this project never joins a submitted goal.
function predecessor(store, project, provider) {
  const open = store.where('tickets', 'projectId', project.id).filter(t => t.status !== 'done');
  if (!open.length) return null;
  const history = new Map(rows(store, project.id).map(row => [row.id, row]));
  let previous = null;
  for (const ticket of open) {
    const source = history.get(ticket.objectiveId);
    if (
      !['delivered', 'withdrawn'].includes(source?.status) ||
      source.workspace !== project.workspace ||
      source.provider !== provider ||
      !source.ticketIds?.includes(ticket.id) ||
      ticket.status !== 'review' ||
      ticket.verified?.revision !== ticket.revision ||
      !ticket.verified?.tree ||
      ticket.workCopy?.status !== 'active' ||
      (previous && (ticket.dependencies?.length !== 1 || ticket.dependencies[0] !== previous.id))
    )
      throw fail('Wait for the existing goal to pass verification or finish the other open tickets first.', 409);
    previous = ticket;
  }
  return { id: previous.id, tree: previous.verified.tree, revision: previous.revision };
}

function checkSite(store, row) {
  if (!row.journey) return;
  const site = store
    .where('local_settings', 'projectId', row.projectId)
    .find(s => s.id === 'project-site:' + row.projectId);
  if (
    site?.stopped ||
    (site && site.workspace !== row.workspace) ||
    (row.ownership?.parent &&
      (!(Date.parse(row.expiresAt) > Date.now()) ||
        (site?.objectiveId !== row.id &&
          (site?.objectiveId !== row.ownership.parent ||
            site?.active !== row.ownership.release ||
            site?.status !== 'healthy' ||
            site?.rolledBack)))) ||
    (row.repairOf &&
      (site?.objectiveId !== row.repairOf ||
        site?.release !== row.failedRelease ||
        !(Date.parse(row.expiresAt) > Date.now())))
  )
    throw changed();
}

// Never silently switch the implementation worker or drop the review
// requirement between planning and a later automatic build or repair.
export function checkObjectiveWorker(app, project, ticket, provider, connection) {
  const row = app.store.get('local_settings', ticket.objectiveId);
  if (
    row.projectId !== project.id ||
    row.workspace !== project.workspace ||
    row.provider !== provider ||
    row.grantId !== ticket.objectiveGrant ||
    !row.ticketIds?.includes(ticket.id) ||
    !['building', 'delivered'].includes(row.status)
  )
    throw changed();
  checkSite(app.store, row);
  const auth = authority(app, project, provider, row.grantId, connection);
  if ((row.repairOf || row.ownership?.parent) && auth.signature !== row.signature) throw changed();
}

export function objectiveApproval(app, run, rowId, connection) {
  const { store } = app;
  const row = store.get('local_settings', rowId);
  if (
    !row.id.startsWith(prefix) ||
    run.type !== 'scope' ||
    run.goal ||
    row.projectId !== run.projectId ||
    row.provider !== run.provider ||
    row.model !== run.model ||
    row.brief !== run.brief ||
    (row.status !== 'queued' && !(['planning', 'awaiting_examples'].includes(row.status) && row.runId === run.id)) ||
    Date.parse(row.expiresAt) <= Date.now() ||
    app.closing ||
    app.queue.preferences().paused ||
    app.autopilot.status(row.projectId)?.status === 'running' ||
    store.where('queue', 'projectId', row.projectId).some(j => !['completed', 'cancelled'].includes(j.status))
  )
    throw changed();
  const project = store.get('projects', row.projectId);
  if (row.journey && !row.repairOf) requirePrivateAccess(row.brief);
  const { signature } = authority(app, project, row.provider, row.grantId, connection);
  if (row.signature !== signature) throw changed();
  const prior = predecessor(store, project, row.provider);
  checkSite(store, row);
  if (row.repairOf) {
    if (prior?.id !== row.repairTicket || prior?.tree !== row.repairTree) throw changed();
  }
  if (row.ownership?.reviewRunId) {
    const parent = store.get('local_settings', row.ownership.parent);
    const review = parent.roadmapReviews?.at(-1);
    const planner = store.get('runs', row.ownership.reviewRunId);
    if (
      !weeklyActive(parent) ||
      !parent.ownership.renew ||
      parent.id !== row.feedbackFor ||
      parent.release !== row.ownership.release ||
      parent.projectId !== project.id ||
      parent.workspace !== project.workspace ||
      review?.status !== 'chosen' ||
      review.runId !== planner.id ||
      review.release !== parent.release ||
      review.since !== parent.ownership.weeklySince ||
      planner.privateObjective !== parent.id ||
      planner.workspace !== row.workspace ||
      planner.projectId !== project.id ||
      planner.provider !== row.provider ||
      !planner.featureRoadmap ||
      planner.status !== 'succeeded' ||
      planner.allowEdits !== false ||
      digest(review.proposal) !== digest(row.ownership.proposal) ||
      !planner.privateProposals?.some(
        item =>
          item.title === review.proposal.change &&
          item.reason === review.proposal.benefit &&
          item.acceptance === review.proposal.measure
      ) ||
      improvementGoal(review.proposal) !== row.brief
    )
      throw changed();
  }
  const context = row.productPlan && row.feedbackFor ? priorProduct(rows(store, project.id), row) : null;
  const examples = exampleBinding(row);
  if (
    row.ownership?.parent &&
    (!context ||
      row.feedbackFor !== row.ownership.parent ||
      digest(context.outcome) !== digest(row.retainedOutcomes?.[0] ?? row.protectedOutcome) ||
      prior?.id !== row.ownership.ticket ||
      prior?.tree !== row.ownership.tree)
  )
    throw changed();
  return {
    objectiveId: row.id,
    ...(examples ? { exampleBinding: examples } : {}),
    ...(row.ownership?.parent ? { managedUpgrade: true } : {}),
    ...(context ? { previousProduct: context } : {}),
    grantId: row.grantId,
    journey: row.journey,
    ...(row.productPlan ? { productPlan: row.productPlan } : {}),
    ...(row.modulePlan ? { modulePlan: true } : {}),
    ...(row.requireExamples ? { requireExamples: true } : {}),
    repairOf: row.repairOf,
    prior,
    signature: digest({
      signature,
      prior,
      id: row.id,
      examples,
      requireExamples: row.requireExamples,
      modulePlan: row.modulePlan,
      ...(row.ownership?.parent
        ? { parent: row.ownership.parent, tree: row.ownership.tree, expiresAt: row.expiresAt }
        : {}),
      brief: row.brief,
      journey: row.journey,
      ...(context ? { context } : {})
    })
  };
}

export function reserveObjective(app, run, prompt, connection) {
  const grantId = run.automaticPlan.grantId;
  if (!grantId) return null;
  const { billing, store } = app;
  const grant = projectGrant(store, run.projectId);
  const quote = billing.quote({
    provider: run.provider,
    model: run.model,
    type: 'scope',
    automaticPlan: run.automaticPlan,
    prompt,
    ticket: null,
    limitUsd: grant.maxUsd
  });
  const bill = billing.prepare(
    run,
    prompt,
    { paidLimitUsd: grant.maxUsd, approvePaid: true, quoteKey: quote.quoteKey, approvedMaxUsd: quote.reservationUsd },
    null
  );
  return fundObjective(store, run.projectId, grantId, run.provider, connection.publicStatus(run.provider), bill);
}

export function claimObjective(store, run) {
  const key = run.automaticPlan?.objectiveId;
  if (key)
    save(store, store.get('local_settings', key), { runId: run.id, status: 'planning', reason: '', retryAt: null });
}

// A product response refers to the exact latest verified result. It never
// accepts a ticket, writes back to source or grants future access.
const checkDue = Symbol('feedback check due');
function currentDelivery(store, project, body) {
  const history = rows(store, project.id);
  const row = history.findLast(x => x.status === 'delivered');
  if (
    !row ||
    row.workspace !== project.workspace ||
    row.id !== body.deliveryId ||
    row.updatedAt !== body.deliveryAt ||
    !row.proof ||
    history.filter(r => r.status !== 'cancelled').at(-1)?.id !== row.id ||
    history.some(x => !['delivered', 'withdrawn', 'cancelled'].includes(x.status))
  )
    throw changed();
  const { evidence } = reviewedChain(store, project, row);
  if (digest(evidence) !== digest(row.proof)) throw changed();
  if (row.release) {
    const site = store.get('local_settings', 'project-site:' + project.id);
    if (
      site.stopped ||
      site.workspace !== project.workspace ||
      site.path !== project.path ||
      site.objectiveId !== row.id ||
      site.active !== row.release ||
      (row.product && site.outcomeDigest !== suiteId(customerTasks(row))) ||
      site.status !== 'healthy' ||
      site.rolledBack
    ) {
      if (body.feedback === true)
        throw fail('This version of the app is no longer available for feedback. Your changes were not applied.', 409);
      throw changed();
    }
    if (!(Date.parse(site.nextCheckAt) > Date.now())) {
      if (body.feedback === true)
        throw Object.assign(fail('Peyton needs a current check of this version before using your feedback.', 409), {
          [checkDue]: site
        });
      throw changed();
    }
  }
  return row;
}

// Retry read-only planning only. A changed grant, a chargeable model,
// customer cancellation or imported work can never be replayed this way.
export function planRecovery(row, run, time = Date.now()) {
  const attempts = row.planRetries ?? 0;
  if (
    !row.recoverPlanning ||
    (row.repairOf &&
      (!row.productSource || row.productSource !== row.repairOf || !row.repairTree || !row.failedRelease)) ||
    row.status !== 'planning' ||
    row.runId !== run.id ||
    run.type !== 'scope' ||
    run.allowEdits !== false ||
    run.automaticPlan?.objectiveId !== row.id ||
    run.projectId !== row.projectId ||
    (run.workspace ?? run.context?.project?.workspace) !== row.workspace ||
    run.provider !== row.provider ||
    row.grantId !== null ||
    capabilities(row.provider).billing !== 'subscription' ||
    run.billing?.uncertain ||
    run.imported ||
    run.importedTicketIds?.length ||
    row.ticketIds?.length ||
    run.planHold ||
    !(run.status === 'interrupted' || (run.status === 'failed' && run.failureKind === 'temporary_connection')) ||
    attempts >= 2
  )
    return null;
  const due = time + 15000 * 4 ** attempts;
  if (!(due < Date.parse(row.expiresAt))) return null;
  return {
    status: 'queued',
    runId: null,
    planRetries: attempts + 1,
    retryAt: new Date(due).toISOString(),
    reason: 'Planning was interrupted. Peyton will retry without repeating completed work.'
  };
}

export async function submitObjective(app, projectId, body) {
  try {
    return await submitOnce(app, projectId, body);
  } catch (error) {
    // Only the read-only delivery checks above can request a retry. No
    // objective has been queued. Recheck all permissions and proof afterward.
    if (!error?.[checkDue]) throw error;
    await app.projectSites.refreshFeedback(error[checkDue]);
    return submitOnce(app, projectId, body);
  }
}

async function submitOnce(app, projectId, body) {
  const connection = await app.settings;
  const { store } = app,
    project = store.get('projects', projectId);
  if (body.workspace !== project.workspace) throw fail('Choose this project in its own Space.', 403);
  if (body.approveDisplay !== undefined || body.previewDisplay !== undefined) {
    const preview = body.previewDisplay !== undefined;
    const allowed = preview ? ['previewDisplay'] : ['approveDisplay', 'approve', 'receipt'];
    const row = rows(store, projectId).find(r => r.id === (preview ? body.previewDisplay : body.approveDisplay));
    if (
      (!preview && body.approve !== true) ||
      row?.status !== 'awaiting_display' ||
      row.workspace !== project.workspace ||
      !row.displayReview?.proposal ||
      body.proposal !== row.displayReview.proposal ||
      body.updatedAt !== row.updatedAt ||
      !row.examplesApprovedAt ||
      !row.journey ||
      !row.ticketIds?.length ||
      !(Date.parse(row.expiresAt) > Date.now()) ||
      Object.keys(body).some(k => !['workspace', 'proposal', 'updatedAt', ...allowed].includes(k)) ||
      authority(app, project, row.provider, row.grantId, connection).signature !== row.signature
    )
      throw changed();
    checkSite(store, row);
    const previews = displayPreviews(store);
    if (preview) {
      const comparison = previews.open(row);
      if (comparison) return comparison;
      // Rebuild an expired comparison through the normal verification path.
      // The old question is retained without conferring approval.
    } else if (!previews.reviewed(row, body.receipt)) {
      throw fail('Open the current comparison before approving this change.', 409);
    }
    const decision = preview ? { expiredAt: now() } : { approvedAt: now() };
    const result = save(store, row, {
      status: 'building',
      reason: '',
      retryAt: null,
      deliveryAttempts: 0,
      displayReview: null,
      displayDecisions: [...(row.displayDecisions ?? []), { ...row.displayReview, ...decision }]
    });
    previews.discard(row.id);
    app.objectives.kick();
    return preview ? { rechecking: true } : result;
  }
  if (body.approveExamples !== undefined) {
    const row = rows(store, projectId).find(r => r.id === body.approveExamples);
    if (
      body.approve !== true ||
      row?.status !== 'awaiting_examples' ||
      row.workspace !== project.workspace ||
      !row.proposal ||
      row.proposal !== body.proposal ||
      Object.keys(body).some(k => !['workspace', 'approveExamples', 'proposal', 'approve'].includes(k))
    )
      throw fail('Please review the latest examples for this goal.', 409);
    const run = store.get('runs', row.runId);
    startAdoptedPlan(app, run, connection, row.proposal, await calculationReadme(app, run));
    return store.get('local_settings', row.id);
  }
  if (
    body.exampleChange !== undefined &&
    (!project.privateApp ||
      body.feedback !== true ||
      body.approve !== true ||
      body.ideaIndex !== undefined ||
      body.startWeekly ||
      body.stopOwnership ||
      body.acceptDelivery ||
      body.dismissIdea ||
      body.retry ||
      body.cancel)
  )
    throw changed();
  // Stopping future work is always available, even when a check is overdue.
  if (body.stopOwnership === true) {
    const row = rows(store, project.id).at(-1);
    if (
      (!row?.ownership?.remaining && !row?.ownership?.weeklySince) ||
      row.id !== body.deliveryId ||
      row.workspace !== body.workspace ||
      row.updatedAt !== body.deliveryAt ||
      row.ownership.stoppedAt
    )
      throw changed();
    const at = now();
    const currentReview = row.roadmapReviews?.at(-1);
    if (currentReview?.status === 'reserved') app.active?.get(currentReview.runId)?.abort();
    return save(store, row, {
      ownership: { ...row.ownership, stoppedAt: at },
      ownershipEvents: [...(row.ownershipEvents ?? []), { at, action: 'stop' }]
    });
  }
  if (
    body.startWeekly === true ||
    body.acceptDelivery === true ||
    body.feedback === true ||
    body.dismissIdea === true
  ) {
    const row = currentDelivery(store, project, body);
    await verifyObjective(app, row, () => {
      if (
        app.closing ||
        app.maintenance ||
        digest(project) !== digest(store.get('projects', projectId)) ||
        digest(currentDelivery(store, project, body)) !== digest(row)
      )
        throw changed();
    });
    if (
      digest(currentDelivery(store, project, body)) !== digest(row) ||
      digest(project) !== digest(store.get('projects', projectId))
    )
      throw changed();
    if (body.startWeekly === true) {
      if (
        body.approve !== true ||
        body.provider !== row.provider ||
        body.updatedAt !== project.updatedAt ||
        body.feedback ||
        body.acceptDelivery ||
        body.dismissIdea ||
        body.ideaIndex !== undefined ||
        !project.privateApp ||
        !row.product?.alternative ||
        !row.release ||
        !row.journey ||
        row.grantId !== null ||
        capabilities(row.provider).billing !== 'subscription' ||
        (row.ownership?.weeklySince &&
          !row.ownership.stoppedAt &&
          (body.renewRoadmap !== true || row.ownership.renew === true)) ||
        rows(store, projectId).at(-1)?.id !== row.id ||
        authority(app, project, row.provider, null, connection).signature !== row.signature
      )
        throw changed();
      const { stoppedAt, remaining, ...evidence } = row.ownership ?? {};
      delete evidence.renew;
      delete evidence.trial;
      delete evidence.cooldownUntil;
      const renewal = body.renewRoadmap === true ? { renew: true } : {};
      const history = [...(row.ownershipEvents ?? [])];
      if (stoppedAt && !history.some(e => e.at === stoppedAt)) history.push({ at: stoppedAt, action: 'stop' });
      const at = now();
      return save(store, row, {
        ownership: {
          ...evidence,
          ...(remaining !== undefined && !evidence.parent ? { previousShortCycle: true } : {}),
          weeklySince: at,
          ...renewal
        },
        ownershipEvents: [...history, { at, action: 'weekly', ...renewal }]
      });
    }
    const index = body.ideaIndex;
    const idea = Number.isInteger(index) ? row.product?.ideas[index] : undefined;
    if (
      index !== undefined &&
      (!idea || row.dismissedIdeas?.some(d => d.index === index) || body.acceptDelivery === true)
    )
      throw changed();
    if (body.dismissIdea === true) {
      if (!idea || body.feedback === true) throw changed();
      return save(store, row, { dismissedIdeas: [...(row.dismissedIdeas ?? []), { index, at: now() }] });
    }
    if (body.acceptDelivery === true) {
      if (row.acceptedAt || body.feedback === true) throw changed();
      return save(store, row, { acceptedAt: now() });
    }
    if (
      body.approve !== true ||
      body.provider !== row.provider ||
      body.deploy !== !!row.journey ||
      body.updatedAt !== project.updatedAt
    )
      throw changed();
    return enqueueObjective(
      app,
      project,
      {
        brief: idea ? idea.change + '\nSuccess means ' + idea.measure : body.brief,
        audience: body.audience,
        device: body.device,
        protectEdits: body.protectEdits,
        protectDates: body.protectDates,
        protectRounding: body.protectRounding,
        exampleChange: body.exampleChange,
        ideaIndex: index,
        provider: row.provider,
        updatedAt: project.updatedAt,
        approve: true,
        grantId: body.grantId ?? null,
        autoRepair: row.autoRepair === true && body.autoRepair === true
      },
      connection,
      row.journey,
      row.id,
      weeklyActive(row) && authority(app, project, row.provider, null, connection).signature === row.signature
        ? weeklyPermission(row)
        : null
    );
  }
  let journey;
  if (body.deploy === true) {
    if (body.approve !== true || body.updatedAt !== project.updatedAt) throw changed();
    journey = project.privateApp ? 'generate' : await projectJourney(app, project);
    if (digest(project) !== digest(store.get('projects', projectId))) throw changed();
  }
  return enqueueObjective(app, project, body, connection, journey);
}

export function enqueueObjective(app, project, body, connection, journey, feedbackFor = null, ownership = null) {
  const { store } = app,
    projectId = project.id;
  const list = rows(store, projectId);
  if (body.retry) {
    const row = list.find(r => r.id === body.retry);
    if (row?.status !== 'held' || !row.journey || !row.ticketIds?.length || row.updatedAt !== body.updatedAt)
      throw changed();
    const result = save(store, row, { status: 'building', reason: '', deliveryAttempts: 0, retryAt: null });
    app.objectives.kick();
    return result;
  }
  if (body.cancel) {
    const row = list.find(x => x.id === body.cancel);
    if (!row || !['queued', 'held', 'awaiting_examples', 'awaiting_display'].includes(row.status))
      throw fail('Only pending goals can be removed.', 409);
    const decline = row.status === 'awaiting_display';
    if (decline && (body.proposal !== row.displayReview?.proposal || body.updatedAt !== row.updatedAt)) throw changed();
    const result = save(store, row, {
      status: row.ticketIds?.length ? 'withdrawn' : 'cancelled',
      ...(decline
        ? {
            displayReview: null,
            displayDecisions: [...(row.displayDecisions ?? []), { ...row.displayReview, declinedAt: now() }],
            reason: 'You chose to keep the current version.'
          }
        : {})
    });
    if (decline) displayPreviews(store).discard(row.id);
    app.objectives.kick();
    return result;
  }
  if (body.approve !== true || body.updatedAt !== project.updatedAt) throw changed();
  const provider = body.provider,
    grantId = body.grantId ?? null;
  const brief = protectedBrief(text(body.brief, 'Goal', 12000, true), body);
  if (project.privateApp || journey) requirePrivateAccess(brief, body.audience, body.device);
  if (project.privateApp && !journey) throw fail('Keep the private app checks enabled for this project.', 409);
  const modulePlan =
    !project.privateApp &&
    project.adoption?.languages?.some(l => l.name === 'JavaScript') &&
    (body.checkExamples === true ||
      /\b(?:calculat\w*|rounding|decimals?|fractional|tariff|kwh|estimates?|billing|part of an hour|small amounts|exported function|unit price|precision|(?:cent|penny) (?:out|off)|split(?:ting)? bills?)\b/i.test(
        brief
      ) ||
      list.some(r => r.modulePlan && !['cancelled', 'withdrawn'].includes(r.status)));
  const pending = list.filter(r => !['cancelled', 'delivered', 'withdrawn'].includes(r.status));
  if (pending.length >= 12 || pending.some(r => r.brief === brief))
    throw fail('This goal is already pending or the project has 12 outstanding goals.', 409);
  const auth = authority(app, project, provider, grantId, connection);
  if (!pending.length) predecessor(store, project, provider);
  const parent = feedbackFor && list.find(item => item.id === feedbackFor);
  if (
    feedbackFor &&
    (!parent || parent.workspace !== project.workspace || parent.provider !== provider || parent.status !== 'delivered')
  )
    throw changed();
  if (body.exampleChange !== undefined && (!parent?.product || !journey || ownership?.parent)) throw changed();
  if (
    ownership &&
    (!project.privateApp ||
      !journey ||
      grantId ||
      pending.length ||
      (ownership.weeklySince
        ? !Number.isFinite(Date.parse(ownership.weeklySince)) || ownership.remaining !== undefined
        : ![0, 1, 2].includes(ownership.remaining)))
  )
    throw changed();
  const row = save(
    store,
    {
      id: prefix + id(),
      workspace: project.workspace,
      projectId,
      provider,
      grantId,
      brief,
      recoverPlanning: !grantId,
      ...(ownership ? { ownership } : {}),
      ...(ownership?.weeklySince && !feedbackFor
        ? {
            ownershipEvents: [
              { at: ownership.weeklySince, action: 'weekly', ...(ownership.renew ? { renew: true } : {}) }
            ]
          }
        : {}),
      ...(modulePlan ? { modulePlan: true, requireExamples: true } : {}),
      ...(project.privateApp && journey
        ? {
            productPlan: 'paired',
            ...(!ownership?.parent ? { requireExamples: true } : {}),
            ...(parent ? inheritExamples(list, parent, body.exampleChange) : { retainedOutcomes: [] })
          }
        : {}),
      ...(feedbackFor ? { feedbackFor, ...(body.ideaIndex !== undefined ? { ideaIndex: body.ideaIndex } : {}) } : {}),
      ...(journey ? { journey, autoRepair: body.autoRepair === true, journeyRepair: body.autoRepair === true } : {}),
      ...auth,
      createdAt: now(),
      expiresAt:
        ownership?.parent && !ownership.weeklySince
          ? list.at(-1).expiresAt
          : new Date(
              Math.min(
                Date.now() + 7 * 86400000,
                grantId ? Date.parse(projectGrant(store, projectId).expiresAt) : Infinity
              )
            ).toISOString()
    },
    { status: 'queued' }
  );
  app.objectives.kick();
  return row;
}

// This standing choice only schedules a fresh, bounded ticket. It never
// extends a worker's time limit or changes a metered allowance.
function weeklyActive(row) {
  return (
    !!row?.ownership?.weeklySince &&
    !row.ownership.stoppedAt &&
    row.ownership.remaining === undefined &&
    row.grantId === null &&
    capabilities(row.provider).billing === 'subscription' &&
    Number.isFinite(Date.parse(row.ownership.weeklySince))
  );
}

export function nextImprovement(project, history, site, time = Date.now()) {
  const row = history.at(-1),
    watch = site?.outcomeWatch;
  if (
    !project.privateApp ||
    project.deletedAt ||
    !row?.ownership ||
    (weeklyActive(row)
      ? !(weeklyReviewAt(row) <= Date.parse(watch?.lastPass))
      : !!row.ownership.weeklySince ||
        ![1, 2].includes(row.ownership.remaining) ||
        !(Date.parse(row.expiresAt) > time)) ||
    row.status !== 'delivered' ||
    row.grantId !== null ||
    capabilities(row.provider).billing !== 'subscription' ||
    row.ownership.stoppedAt ||
    row.repairId ||
    !row.product?.alternative ||
    row.projectId !== project.id ||
    row.workspace !== project.workspace ||
    site?.workspace !== row.workspace ||
    site.projectId !== project.id ||
    site.objectiveId !== row.id ||
    !row.release ||
    site.active !== row.release ||
    site.status !== 'healthy' ||
    site.stopped ||
    site.rolledBack ||
    !(Date.parse(site.nextCheckAt) > time) ||
    watch?.objective !== row.id ||
    watch.release !== row.release ||
    watch.digest !== suiteId(customerTasks(row)) ||
    !(watch.streak >= 3) ||
    !(Date.parse(watch.lastPass) <= time) ||
    time - Date.parse(watch.lastPass) > 180000
  )
    return;
  // null means a fresh planning turn is due. undefined means do nothing.
  if (weeklyActive(row) && row.ownership.renew === true) return null;
  return roadmap(row, history, site)[0]?.index;
}

function improvementGoal(idea) {
  return (
    idea.change +
    '\nSuccess means ' +
    idea.measure +
    '\nDeliver this private improvement in exactly one Build ticket. Preserve existing behavior and data.'
  );
}

export function createObjectives(app) {
  const { store } = app;
  const pending = store.db.prepare(
    "SELECT data FROM local_settings WHERE id GLOB 'project-objective:*' AND json_extract(data,'$.status') NOT IN ('delivered','cancelled','withdrawn') ORDER BY (json_extract(data,'$.repairOf') IS NOT NULL) DESC, rowid"
  );
  // Resume only from the latest healthy delivery. Derive the permission,
  // task and predecessor here, never from a browser or worker payload.
  const managed = store.db.prepare(
    `SELECT data FROM local_settings
       WHERE rowid IN (SELECT max(rowid) FROM local_settings WHERE id GLOB 'project-objective:*' GROUP BY json_extract(data,'$.projectId'))
       AND json_extract(data,'$.status')='delivered' AND json_extract(data,'$.ownership.stoppedAt') IS NULL
       AND ((json_extract(data,'$.expiresAt')>? AND json_extract(data,'$.ownership.remaining')>0)
         OR json_extract(data,'$.ownership.weeklySince') IS NOT NULL)
       ORDER BY rowid`
  );
  const deferred = new Map();
  let activeReview;
  async function advance() {
    if (!idle()) return;
    for (const item of managed.all(now())) {
      if (!idle()) return;
      let row = JSON.parse(item.data);
      const last = row.roadmapReviews?.at(-1);
      const due = row.ownership.renew && last?.since === row.ownership.weeklySince ? Date.parse(last.nextAt) : 0;
      if (
        !(due <= Date.now()) ||
        deferred.get(row.projectId) > Date.now() ||
        (row.ownership.weeklySince && !(weeklyReviewAt(row) <= Date.now()))
      )
        continue;
      deferred.delete(row.projectId);
      try {
        const connection = await app.settings;
        const project = store.get('projects', row.projectId);
        const history = rows(store, project.id);
        const site = store.get('local_settings', 'project-site:' + project.id);
        const index = nextImprovement(project, history, site);
        if (
          row.id !== history.at(-1)?.id ||
          index === undefined ||
          !(due <= Date.parse(site.outcomeWatch.lastPass)) ||
          app.autopilot.status(project.id)?.status === 'running'
        )
          continue;
        const body = { deliveryId: row.id, deliveryAt: row.updatedAt };
        const guard = (planning = false) => {
          if (
            !(planning
              ? available() &&
                !app.startingRun &&
                !app.context7?.busy &&
                app.active.size === 1 &&
                app.active.get(row.roadmapReviews.at(-1).runId) === activeReview
              : idle()) ||
            app.autopilot.status(project.id)?.status === 'running' ||
            digest(store.get('projects', project.id)) !== digest(project) ||
            digest(currentDelivery(store, project, body)) !== digest(row) ||
            authority(app, project, row.provider, null, connection).signature !== row.signature ||
            nextImprovement(project, rows(store, project.id), store.get('local_settings', site.id)) !== index
          )
            throw changed();
        };
        guard();
        await verifyObjective(app, row, guard);
        let review;
        if (index === null) {
          const worker = planningWorker(app, row.workspace);
          if (!worker || worker.id !== row.provider) continue;
          guard();
          const at = now(),
            runId = id();
          const assess = () => assessRoadmap(row, saveSample(store, row, Date.now()), Date.now());
          const assessment = assess();
          const prior = history.filter(h => h.workspace === row.workspace && h.projectId === project.id);
          const { outline, evidence } = discovery(project, prior, site, assessment);
          // Charge the week before handing over to the read-only planner. A
          // restart, Stop or concurrent edit cannot replay this consultation.
          const booking = {
            at,
            runId,
            since: row.ownership.weeklySince,
            ...assessment,
            status: 'reserved',
            release: row.release,
            checks: evidence.checks,
            nextAt: nextReviewAt(at, 0)
          };
          row = save(store, row, { roadmapReviews: [...(row.roadmapReviews ?? []), booking] });
          body.deliveryAt = row.updatedAt;
          activeReview = new AbortController();
          let plan;
          try {
            plan = await planFeatures(
              app,
              {
                p: project,
                state: {},
                privateReview: { runId, objectiveId: row.id, outline, beforeStart: () => guard(true) }
              },
              worker,
              activeReview,
              at,
              [],
              evidence
            );
          } catch {
            app.diagnostics?.log('objectives.roadmap_unavailable', {});
          } finally {
            activeReview = null;
          }
          guard();
          await verifyObjective(app, row, guard);
          const fresh = assessRoadmap(history.at(-1), saveSample(store, row, Date.now()), Date.now());
          const valid = plan && assessment.target === fresh.target && assessment.outcome === fresh.outcome;
          const proposal = valid ? chooseDiscovery(plan.items, prior) : undefined;
          const empty = proposal ? 0 : Math.min(3, (last?.since === booking.since ? (last.empty ?? 0) : 0) + 1);
          review = {
            ...booking,
            status: proposal ? 'chosen' : valid ? 'empty' : 'unavailable',
            proposal,
            tokens: plan?.tokens,
            empty,
            nextAt: nextReviewAt(at, empty)
          };
        }
        store.atomic(() => {
          guard();
          if (review) {
            save(store, row, { roadmapReviews: [...row.roadmapReviews.slice(0, -1), review] });
            if (!review.proposal) return;
          }
          const source = row.proof.at(-1);
          const idea = review?.proposal ?? row.product.ideas[index];
          enqueueObjective(
            app,
            project,
            {
              brief: improvementGoal(idea),
              ideaIndex: index ?? undefined,
              provider: row.provider,
              updatedAt: project.updatedAt,
              approve: true,
              autoRepair: row.autoRepair
            },
            connection,
            row.journey,
            row.id,
            {
              parent: row.id,
              release: row.release,
              ticket: row.ticketIds.at(-1),
              tree: source.tree,
              ...(weeklyActive(row) ? weeklyPermission(row) : { remaining: row.ownership.remaining - 1 }),
              ...(review
                ? {
                    proposal: idea,
                    reviewRunId: review.runId,
                    ...(review.target
                      ? { trial: { release: row.release, baseline: review.current, misses: review.misses } }
                      : {}),
                    ...(review.cooldownUntil ? { cooldownUntil: review.cooldownUntil } : {})
                  }
                : {}),
              healthyChecks: site.outcomeWatch.streak
            }
          );
        });
        return;
      } catch {
        // A concurrent edit, changed authority or stale proof is never an
        // invitation to manufacture new permissions or replace a delivery.
        deferred.set(row.projectId, Date.now() + 60000);
        app.diagnostics?.log('objectives.improvement_deferred', {});
      }
    }
  }
  // Only a repeated, host-observed product fault can spend the single
  // recovery attempt. Never forward console output, cookies or site data.
  function incident(site, latest, reason) {
    const customer = /^customer:(desktop|mobile):([1-9]|10)(?::([2-9]|[1-9]\d+))?$/.exec(reason);
    const step = customer || journeyFailure(reason);
    if (
      closed ||
      app.closing ||
      app.maintenance ||
      !latest?.id?.startsWith(prefix) ||
      (!step && !['javascript', 'empty_page', 'missing_script'].includes(reason))
    )
      return;
    store.atomic(() => {
      const source = store.get('local_settings', latest.id);
      const weekly =
        weeklyActive(source) &&
        source.status === 'delivered' &&
        source.release === latest.release &&
        source.product?.alternative &&
        rows(store, site.projectId).at(-1)?.id === source.id;
      if (
        !['building', 'delivered'].includes(source.status) ||
        !source.journey ||
        source.runId !== latest.runId ||
        source.workspace !== site.workspace ||
        source.projectId !== site.projectId ||
        source.repairId ||
        source.repairOf ||
        !source.autoRepair ||
        (step && !source.journeyRepair) ||
        (customer &&
          (!source.product ||
            site.outcomeDigest !== suiteId(customerTasks(source)) ||
            latest.outcomeDigest !== site.outcomeDigest ||
            !(+customer[2] <= customerTasks(source)[Number(customer[3] ?? 1) - 1]?.steps.length))) ||
        site.stopped ||
        (!weekly && !(Date.parse(source.expiresAt) > Date.now()))
      )
        return;
      const project = store.get('projects', site.projectId);
      const ticket = store.get('tickets', source.ticketIds.at(-1));
      if (
        (weekly && (!project.privateApp || site.objectiveId !== source.id || site.release !== source.release)) ||
        ticket.status !== 'review' ||
        ticket.verified?.tree !== latest.tree ||
        ticket.verified.revision !== ticket.revision ||
        ticket.objectiveId !== source.id ||
        ticket.workCopy?.status !== 'active' ||
        rows(store, project.id).some(
          r =>
            r.id !== source.id &&
            ['planning', 'building', 'held', 'awaiting_examples', 'awaiting_display'].includes(r.status)
        )
      )
        return;
      const repairId = prefix + id();
      const symptom = step
        ? (customer ? 'independent customer task ' + (customer[3] ?? '1') + ' on ' : 'the verified ') +
          step[1] +
          ' interaction failing at step ' +
          step[2] +
          ' in a clean browser with synthetic records.'
        : {
            javascript: 'an uncaught JavaScript error',
            missing_script: 'a missing script',
            empty_page: 'an empty page'
          }[reason] +
          ' on startup in a fresh signed-out browser with no session or saved data. Handle unavailable access safely.';
      save(store, source, {
        status: 'withdrawn',
        reason: 'The deployed version failed two checks. One repair is queued.',
        repairId
      });
      save(
        store,
        {
          id: repairId,
          createdAt: now(),
          projectId: project.id,
          workspace: source.workspace,
          signature: source.signature,
          provider: source.provider,
          grantId: source.grantId,
          model: source.model,
          journey: latest.journey,
          ...(source.product
            ? {
                product: source.product,
                productSource: source.id,
                ...inheritExamples(rows(store, site.projectId), source)
              }
            : {}),
          // A repair cannot repair itself. Resume the weekly observation
          // only once the separately checked replacement is delivered.
          ...(weekly ? { ownership: weeklyPermission(source), autoRepair: true, journeyRepair: true } : {}),
          expiresAt: weekly ? new Date(Date.now() + 7 * 86400000).toISOString() : source.expiresAt,
          repairOf: source.id,
          recoverPlanning: source.grantId === null && !!source.product,
          repairTicket: ticket.id,
          repairTree: latest.tree,
          failedRelease: latest.release,
          brief: (
            'Plan exactly one Build ticket to resolve ' +
            symptom +
            ' Fix the app, add a regression test and keep the original browser journey, data and features intact. Original goal follows.\n' +
            source.brief
          ).slice(0, 12000)
        },
        { status: 'queued' }
      );
    });
    kick();
  }
  let current,
    timer,
    closed = false;
  const idle = () => available() && !app.hasActive();
  const available = () =>
    !closed &&
    !app.closing &&
    !app.writesInFlight &&
    !app.maintenance &&
    !app.reviewPumping &&
    !app.queue.preferences().paused;
  async function dispatch() {
    if (!available() || app.startingRun) return;
    const blocked = new Set();
    for (const item of pending.all()) {
      let row = JSON.parse(item.data);
      if (blocked.has(row.projectId)) continue;
      blocked.add(row.projectId);
      if (
        ['held', 'awaiting_examples', 'awaiting_display'].includes(row.status) ||
        Date.parse(row.retryAt) > Date.now()
      )
        continue;
      if (!idle() && (row.status !== 'queued' || !allowPrivateOverlap(app, row.projectId, row.id))) continue;
      try {
        store.get('projects', row.projectId);
        if (row.runId) {
          const run = store.get('runs', row.runId);
          if (run.status === 'running') continue;
          const retry = planRecovery(row, run);
          if (retry) {
            save(store, row, retry);
            continue;
          }
          if (
            run.projectId !== row.projectId ||
            (run.workspace ?? run.context?.project?.workspace) !== row.workspace ||
            run.status !== 'succeeded' ||
            run.automaticPlan?.objectiveId !== row.id ||
            !run.imported ||
            !run.importedTicketIds?.length ||
            digest(run.importedTicketIds) !== digest(row.ticketIds)
          )
            throw fail(run.planHold || 'Planning stopped. No automatic replay was made.', 409);
          const tickets = run.importedTicketIds.map(key => store.get('tickets', key));
          const ready = tickets.every(
            t =>
              t.objectiveId === row.id &&
              (t.status === 'done' || (t.status === 'review' && t.verified?.tree && t.verified.revision === t.revision))
          );
          if (ready) {
            let release;
            const connection = await app.settings;
            const guard = () => {
              const project = store.get('projects', row.projectId);
              if (
                closed ||
                app.closing ||
                app.maintenance ||
                app.queue.preferences().paused ||
                project.workspace !== row.workspace ||
                (row.ownership?.parent && !(Date.parse(row.expiresAt) > Date.now())) ||
                digest(row) !== digest(store.get('local_settings', row.id)) ||
                digest(run) !== digest(store.get('runs', run.id)) ||
                (row.journey &&
                  authority(app, project, row.provider, row.grantId, connection).signature !== row.signature)
              )
                throw changed();
            };
            const proof = await verifyObjective(app, row, guard);
            guard();
            if (row.journey) {
              checkSite(store, row);
              release = await app.projectSites.deploy(row, guard);
              guard();
            }
            save(store, row, {
              status: 'delivered',
              proof,
              verifiedAt: now(),
              retryAt: null,
              ticketIds: run.importedTicketIds,
              reason: '',
              ...(release ? { release } : {})
            });
            if (row.repairOf) {
              const prior = store.get('local_settings', row.repairOf);
              if (prior.repairId === row.id) save(store, prior, { reason: 'A verified repair replaced this release.' });
            }
            app.notifyUpdate({
              key: row.id + ':deployed',
              workspace: row.workspace,
              kind: 'complete',
              title: release ? 'Private app deployed' : 'Ready to try',
              message: release
                ? 'Open the verified app from Project goals. Health checks are running.'
                : 'Peyton matched the finished work to its checks and independent review. The original is unchanged by delivery.'
            });
            continue;
          }
          if (
            tickets.every(t => ['review', 'done'].includes(t.status)) &&
            app.autopilot.status(row.projectId)?.status === 'finished'
          )
            throw fail('Peyton could not confirm all checks and independent reviews. No delivery was made.', 409);
          const stopped = store
            .where('queue', 'projectId', row.projectId)
            .find(
              j =>
                run.importedTicketIds.includes(j.ticketId) &&
                ['paused', 'awaiting_approval', 'blocked'].includes(j.status)
            );
          const reason = stopped?.reason || '';
          if (row.status === 'planning' || (row.reason || '') !== reason)
            save(store, row, { status: 'building', ticketIds: run.importedTicketIds, reason });
          continue;
        }
        if (row.status !== 'queued' || app.autopilot.status(row.projectId)?.status === 'running') continue;
        if (!idle() && (!available() || app.startingRun || !allowPrivateOverlap(app, row.projectId, row.id))) return;
        // A queued goal may predate the delivery it extends. Bind at dispatch
        // once its predecessor is known, including pre-upgrade queued goals.
        if ((row.productPlan || row.productSource) && !row.examplesFrom) {
          const history = rows(store, row.projectId);
          const sourceId = row.repairOf ?? row.feedbackFor;
          const parent = sourceId
            ? history.find(r => r.id === sourceId)
            : history.findLast(r => r.status === 'delivered' && r.product);
          if (sourceId && !parent) throw changed();
          if (parent) {
            if (parent.provider !== row.provider || parent.workspace !== row.workspace) throw changed();
            row = save(store, row, inheritExamples(history, parent));
          }
        }
        await app.startRun({
          type: 'scope',
          projectId: row.projectId,
          brief: row.brief,
          provider: row.provider,
          model: row.model,
          [objectiveRequest]: row.id
        });
        if (app.active?.size !== 1) return;
      } catch (error) {
        if (closed || app.closing || isWorkBusy(error)) return;
        const fresh = store.get('local_settings', row.id);
        if (digest(fresh) !== digest(row)) continue;
        if (error.displayReview && row.status === 'building' && row.examplesApprovedAt) {
          const decision = save(store, row, {
            status: 'awaiting_display',
            displayReview: { ...error.displayReview, askedAt: now() },
            reason: error.message,
            retryAt: null
          });
          app.notifyUpdate({
            key: row.id + ':display:' + decision.updatedAt,
            workspace: row.workspace,
            kind: 'attention',
            title: 'Review a display change',
            message: error.message
          });
          continue;
        }
        if (
          error.readinessInterrupted === true &&
          row.status === 'queued' &&
          !row.runId &&
          row.grantId === null &&
          (!row.repairOf || row.recoverPlanning) &&
          (row.readinessRetries?.length ?? 0) < 2
        ) {
          const retries = row.readinessRetries ?? [];
          const due = Date.now() + (retries.length ? 60000 : 15000);
          if (due < Date.parse(row.expiresAt)) {
            const retryAt = new Date(due).toISOString();
            save(store, row, {
              retryAt,
              readinessRetries: [...retries, { at: now(), retryAt }],
              reason: 'Peyton will reconnect before planning.'
            });
            continue;
          }
        }
        if (
          (error.retryDeployment ||
            (row.status === 'building' && ['EMFILE', 'ENFILE', 'EBUSY', 'EAGAIN'].includes(error.code))) &&
          (row.deliveryAttempts ?? 0) < 3
        ) {
          const deliveryAttempts = (row.deliveryAttempts ?? 0) + 1;
          save(store, row, {
            deliveryAttempts,
            retryAt: new Date(Date.now() + 30000 * deliveryAttempts).toISOString(),
            reason: 'Verification is temporarily unavailable. Peyton will check again without rebuilding.'
          });
        } else
          save(store, row, {
            status: 'held',
            ...(error.retryDeployment ? { retryAt: null } : {}),
            reason: error.retryDeployment
              ? 'Peyton could not finish verifying the private app after three retries. Delivery is on hold. No further check is scheduled.'
              : error.status
                ? error.message
                : row.journey && row.ticketIds?.length
                  ? 'Peyton could not verify the private app. Delivery is on hold.'
                  : 'Peyton could not finish this goal. Work is on hold.'
          });
      }
    }
  }
  function kick() {
    if (closed || timer || current) return;
    timer = setTimeout(() => {
      timer = null;
      current = dispatch()
        .then(advance)
        .catch(() => app.diagnostics?.log('objectives.dispatch_failed', {}))
        .finally(() => {
          current = null;
        });
    }, 750);
    timer.unref();
  }
  return {
    kick,
    incident,
    async close() {
      closed = true;
      activeReview?.abort();
      clearTimeout(timer);
      await current;
    }
  };
}
