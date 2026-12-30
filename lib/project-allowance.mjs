import { capabilities, supportsBoundedApi } from './providers.mjs';
import { createHash } from 'node:crypto';
import { fail, id, now } from './store.mjs';

// Never accepted from HTTP, saved queue fields, backups or worker output.
export const projectApproval = Symbol('queued project execution');
const key = projectId => 'execution-allowance:' + projectId;
const units = usd => Math.round(usd * 1e6);
export function projectGrant(store, projectId) {
  try {
    const row = store.get('local_settings', key(projectId));
    if (row?.active && row.projectId === projectId) return row;
  } catch (error) {
    if (error.status !== 404 && store.db) throw error;
  }
  return null;
}

function totals(runs, grant = null) {
  let micros = 0,
    unknown = false;
  const pending = [];
  for (const run of runs) {
    if (run.billing?.approval !== 'project-execution') continue;
    const cost = run.billing.accountedUsd;
    if (!Number.isFinite(cost) || cost < 0) {
      unknown = true;
      continue;
    }
    if (!run.billing.uncertain) {
      micros += units(cost);
      continue;
    }
    const reserved = run.billing.reservationUsd;
    if (
      !['failed', 'interrupted', 'cancelled'].includes(run.status) ||
      !Number.isFinite(reserved) ||
      reserved <= 0 ||
      !run.billing.executionGrant ||
      reserved > run.billing.approvedMaxUsd ||
      !Number.isFinite(run.billing.approvedMaxUsd)
    ) {
      unknown = true;
      micros += units(cost);
      continue;
    }
    const usd = Math.max(cost, reserved);
    micros += units(usd);
    const entry = { runId: run.id, grantId: run.billing.executionGrant, usd };
    if (
      !grant?.carriedReservations?.some(
        saved => saved.runId === entry.runId && saved.grantId === entry.grantId && saved.usd === entry.usd
      )
    )
      pending.push(entry);
  }
  const carry =
    !unknown && pending.length
      ? {
          digest: createHash('sha256').update(JSON.stringify(pending)).digest('hex'),
          usd: pending.reduce((sum, e) => sum + units(e.usd), 0) / 1e6,
          pending
        }
      : null;
  return { spentUsd: micros / 1e6, uncertain: unknown || !!pending.length, ...(carry ? { carry } : {}) };
}

export function projectAllowanceSummary(settings, runs, projects) {
  const charges = new Map();
  for (const run of runs) {
    if (run.billing?.approval !== 'project-execution') continue;
    if (!charges.has(run.projectId)) charges.set(run.projectId, []);
    charges.get(run.projectId).push(run);
  }
  const available = new Map(projects.map(p => [p.id, p.workspace]));
  return Object.fromEntries(
    settings
      .filter(row => row.projectId && row.id === key(row.projectId) && row.workspace === available.get(row.projectId))
      .map(row => [row.projectId, { ...row, ...totals(charges.get(row.projectId) ?? [], row) }])
  );
}

export async function saveProjectAllowance(app, projectId, body) {
  const settings = await app.settings;
  return grantProjectAllowance(app, projectId, body, settings);
}
export function grantProjectAllowance(app, projectId, body, settings) {
  const { store, billing } = app;
  const project = store.get('projects', projectId);
  if (body.workspace !== project.workspace) throw fail('Choose this project in its own Space.', 403);
  const old = projectGrant(store, projectId);
  const ledger =
    old ??
    store
      .where('local_settings', 'projectId', projectId)
      .find(row => row.id === key(projectId) && row.workspace === project.workspace);
  if ((body.previous ?? null) !== (old?.grantId ?? null))
    throw fail('The project allowance changed. Refresh first.', 409);
  const record = {
    id: key(projectId),
    projectId,
    workspace: project.workspace,
    updatedAt: now(),
    ...(ledger?.carriedReservations ? { carriedReservations: ledger.carriedReservations } : {})
  };
  if (body.revoke === true) return store.put('local_settings', { ...record, active: false });
  const { provider, model, maxUsd, days } = body;
  if (
    body.includeGoals === true &&
    (!project.adoption || !capabilities(provider).toolLoop || project.isolation !== 'ticket')
  )
    throw fail('Whole-goal funding needs an adopted project with a bounded coding worker and separate copies.', 409);
  if (!supportsBoundedApi(provider) || !app.allowedProviders(project.workspace).includes(provider))
    throw fail('Choose an allowed direct API worker.', 403);
  if (
    !Number.isFinite(maxUsd) ||
    maxUsd < 0.01 ||
    maxUsd > 10000 ||
    !Number.isInteger(days) ||
    days < 1 ||
    days > 30 ||
    body.approve !== true
  )
    throw fail('Confirm a positive project allowance up to $10,000 for 1 to 30 days.');
  const status = settings.publicStatus(provider);
  if (
    !status.available ||
    !status.lastCheck?.ok ||
    status.lastCheck.creditAvailable === false ||
    !status.lastCheck.at ||
    status.lastCheck.at !== body.checkedAt ||
    model !== status.model
  )
    throw fail('Check this connection and its selected model before granting automatic spending.', 409);
  const rate = billing.confirmedRate(model);
  if (
    body.rateAt !== rate.confirmedAt ||
    body.path !== project.path ||
    body.isolation !== (project.isolation ?? 'shared')
  )
    throw fail('The prices or project folder changed. Refresh first.', 409);
  const { spentUsd, uncertain, carry } = totals(
    store.where('runs', 'projectId', project.id, { includeDeleted: true }),
    ledger
  );
  // Only a new, explicit grant can carry a failed call at its full ceiling.
  // The old receipt remains uncertain. Never retry it or release its funds.
  if (
    (uncertain && (!carry || body.carry !== carry.digest)) ||
    (body.carry && body.carry !== carry?.digest) ||
    units(spentUsd) >= units(maxUsd)
  )
    throw fail('This limit must cover prior automatic spending with no unresolved reservations.', 409);
  if (carry)
    record.carriedReservations = [
      ...(ledger?.carriedReservations ?? []),
      ...carry.pending.map(entry => ({ ...entry, at: record.updatedAt }))
    ];
  const expiresAt = new Date(
    Math.min(Date.now() + days * 86400000, Date.parse(rate.confirmedAt) + 30 * 86400000)
  ).toISOString();
  return store.put('local_settings', {
    ...record,
    active: true,
    includeGoals: body.includeGoals === true,
    grantId: id(),
    provider,
    model,
    path: project.path,
    isolation: project.isolation ?? 'shared',
    checkedAt: status.lastCheck.at,
    rate,
    expiresAt,
    maxUsd: units(maxUsd) / 1e6
  });
}

function covers(store, grant, project, ticket, bill) {
  if (
    !grant ||
    grant.workspace !== project.workspace ||
    project.id !== grant.projectId ||
    (ticket &&
      (ticket.workspace !== project.workspace ||
        ticket.projectId !== project.id ||
        (ticket.objectiveGrant && ticket.objectiveGrant !== grant.grantId))) ||
    project.path !== grant.path ||
    (project.isolation ?? 'shared') !== grant.isolation ||
    !supportsBoundedApi(bill.provider) ||
    grant.model !== bill.model ||
    grant.provider !== bill.provider ||
    !(Date.parse(grant.expiresAt) > Date.now()) ||
    JSON.stringify(grant.rate) !== JSON.stringify(bill.rate) ||
    !Number.isFinite(bill.reservationUsd) ||
    bill.reservationUsd <= 0 ||
    !Number.isFinite(grant.maxUsd)
  )
    return false;
  if (ticket && (ticket.budgetSetAt || ticket.budgetUsd > 0) && !bill.affordable) return false;
  const { spentUsd, uncertain } = totals(store.where('runs', 'projectId', project.id, { includeDeleted: true }), grant);
  return !uncertain && units(spentUsd) + units(bill.reservationUsd) <= units(grant.maxUsd);
}

// Approval is attached only at enqueue time. Updating a limit does not revive
// old or restored work, nor does it turn a read-only phase into an editable one.
export function queueApproval(store, job, ticket, project, input, estimate) {
  if (
    !job.executionGrant ||
    input.type !== 'execute' ||
    input.queueId !== job.id ||
    input.provider !== estimate.provider
  )
    return false;
  const grant = projectGrant(store, project.id);
  if (grant?.grantId !== job.executionGrant || !covers(store, grant, project, ticket, estimate)) return false;
  input[projectApproval] = grant.grantId;
  input.approvePaid = true;
  input.approvedMaxUsd = estimate.reservationUsd;
  input.quoteKey = estimate.quoteKey;
  return true;
}

export function confirmProjectApproval(store, run, ticket, input, status) {
  const project = store.get('projects', run.projectId);
  const grant = projectGrant(store, project.id);
  const job = store.get('queue', input.queueId);
  if (
    !grant ||
    grant.grantId !== input[projectApproval] ||
    grant.grantId !== job.executionGrant ||
    !['queued', 'blocked'].includes(job.status) ||
    job.ticketId !== ticket.id ||
    job.projectId !== project.id ||
    run.type !== 'execute' ||
    !status.available ||
    !status.lastCheck?.ok ||
    status.lastCheck.creditAvailable === false ||
    status.model !== grant.model ||
    status.lastCheck.at !== grant.checkedAt ||
    !covers(store, grant, project, store.get('tickets', ticket.id), run.billing)
  )
    throw fail('The project allowance or connection changed. Review it in Spending controls.', 409);
  return { ...run.billing, approval: 'project-execution', executionGrant: grant.grantId, projectMaxUsd: grant.maxUsd };
}

// Apply the same ledger to planning and supporting calls only when the
// owner deliberately extended execution funding to submitted goals.
export function fundObjective(store, projectId, grantId, provider, status, bill) {
  const grant = projectGrant(store, projectId);
  const project = store.get('projects', projectId);
  if (
    !grant?.includeGoals ||
    grant.grantId !== grantId ||
    !status?.available ||
    !status.lastCheck?.ok ||
    status.lastCheck.creditAvailable === false ||
    status.lastCheck.at !== grant.checkedAt ||
    status.model !== grant.model ||
    !covers(store, grant, project, null, { ...bill, provider })
  )
    throw fail('The goal allowance, worker or remaining balance no longer covers this call.', 409);
  return { ...bill, provider, approval: 'project-execution', executionGrant: grantId, projectMaxUsd: grant.maxUsd };
}
