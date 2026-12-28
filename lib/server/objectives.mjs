import { createHash } from 'node:crypto';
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
      source?.status !== 'delivered' ||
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
  authority(app, project, provider, row.grantId, connection);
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
    (row.status !== 'queued' && !(row.status === 'planning' && row.runId === run.id)) ||
    Date.parse(row.expiresAt) <= Date.now() ||
    app.closing ||
    app.queue.preferences().paused ||
    app.autopilot.status(row.projectId)?.status === 'running' ||
    store.where('queue', 'projectId', row.projectId).some(j => !['completed', 'cancelled'].includes(j.status))
  )
    throw changed();
  const project = store.get('projects', row.projectId);
  const { signature } = authority(app, project, row.provider, row.grantId, connection);
  if (row.signature !== signature) throw changed();
  const prior = predecessor(store, project, row.provider);
  return {
    objectiveId: row.id,
    grantId: row.grantId,
    prior,
    signature: digest({ signature, prior, id: row.id, brief: row.brief })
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
  if (key) save(store, store.get('local_settings', key), { runId: run.id, status: 'planning' });
}

export async function submitObjective(app, projectId, body) {
  const connection = await app.settings;
  const { store } = app,
    project = store.get('projects', projectId);
  if (body.workspace !== project.workspace) throw fail('Choose this project in its own Space.', 403);
  const list = rows(store, projectId);
  if (body.cancel) {
    const row = list.find(x => x.id === body.cancel);
    if (!row || !['queued', 'held'].includes(row.status)) throw fail('Only pending goals can be removed.', 409);
    const result = save(store, row, { status: 'cancelled' });
    app.objectives.kick();
    return result;
  }
  if (body.approve !== true || body.updatedAt !== project.updatedAt) throw changed();
  const provider = body.provider,
    grantId = body.grantId ?? null;
  const brief = text(body.brief, 'Goal', 12000, true);
  const pending = list.filter(r => !['cancelled', 'delivered'].includes(r.status));
  if (pending.length >= 12 || pending.some(r => r.brief === brief))
    throw fail('This goal is already pending or the project has 12 outstanding goals.', 409);
  const auth = authority(app, project, provider, grantId, connection);
  if (!pending.length) predecessor(store, project, provider);
  const row = save(
    store,
    {
      id: prefix + id(),
      workspace: project.workspace,
      projectId,
      provider,
      grantId,
      brief,
      ...auth,
      createdAt: now(),
      expiresAt: new Date(
        Math.min(Date.now() + 7 * 86400000, grantId ? Date.parse(projectGrant(store, projectId).expiresAt) : Infinity)
      ).toISOString()
    },
    { status: 'queued' }
  );
  app.objectives.kick();
  return row;
}

export function createObjectives(app) {
  const { store } = app;
  const pending = store.db.prepare(
    "SELECT data FROM local_settings WHERE id GLOB 'project-objective:*' AND json_extract(data,'$.status') NOT IN ('delivered','cancelled') ORDER BY rowid"
  );
  let current,
    timer,
    closed = false;
  const idle = () =>
    !closed &&
    !app.closing &&
    !app.hasActive() &&
    !app.writesInFlight &&
    !app.maintenance &&
    !app.reviewPumping &&
    !app.queue.preferences().paused;
  async function dispatch() {
    if (!idle()) return;
    const blocked = new Set();
    for (const item of pending.all()) {
      const row = JSON.parse(item.data);
      if (blocked.has(row.projectId)) continue;
      blocked.add(row.projectId);
      if (row.status === 'held') continue;
      try {
        store.get('projects', row.projectId);
        if (row.runId) {
          const run = store.get('runs', row.runId);
          if (run.status === 'running') continue;
          if (!run.imported || !run.importedTicketIds?.length)
            throw fail(run.planHold || 'Planning stopped. No automatic replay was made.', 409);
          const tickets = run.importedTicketIds.map(key => store.get('tickets', key));
          const ready = tickets.every(
            t =>
              t.objectiveId === row.id &&
              (t.status === 'done' || (t.status === 'review' && t.verified?.tree && t.verified.revision === t.revision))
          );
          if (ready) {
            save(store, row, { status: 'delivered', ticketIds: run.importedTicketIds, reason: '' });
            continue;
          }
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
        if (!idle()) return;
        await app.startRun({
          type: 'scope',
          projectId: row.projectId,
          brief: row.brief,
          provider: row.provider,
          model: row.model,
          [objectiveRequest]: row.id
        });
        return;
      } catch (error) {
        if (closed || app.closing) return;
        const fresh = store.get('local_settings', row.id);
        if (fresh.status === row.status && fresh.runId === row.runId)
          save(store, row, {
            status: 'held',
            reason: error.status ? error.message : 'Planning stopped safely. Check the project and worker.'
          });
      }
    }
  }
  function kick() {
    if (closed || timer || current) return;
    timer = setTimeout(() => {
      timer = null;
      current = dispatch()
        .catch(() => app.diagnostics?.log('objectives.dispatch_failed', {}))
        .finally(() => {
          current = null;
        });
    }, 750);
    timer.unref();
  }
  return {
    kick,
    async close() {
      closed = true;
      clearTimeout(timer);
      await current;
    }
  };
}
