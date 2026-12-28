import { submitObjective } from '../objectives.mjs';
import { createPrivateApp } from '../private-apps.mjs';
import { saveProjectAllowance } from '../../project-allowance.mjs';
import { saveReviewSettings } from '../../code-review.mjs';
import { amount } from '../../billing.mjs';
import { fail, now } from '../../store.mjs';
import { recordControl } from '../../outcome-autopilot.mjs';
import { NEXT } from './next.mjs';

// Trash, queue, billing, notifications and recommendation routes.
// Returns NEXT when no route in this group matches.
export function createWorkspaceRoutes(app) {
  const { trash, store, quoteRun, hasActive, billing, refreshAllRates, findRun, recommend, models } = app;
  return async function workspaceRoutes(method, path, body) {
    if (method === 'POST' && path === '/api/private-apps') return createPrivateApp(app, body);
    if (method === 'GET' && path === '/api/trash') return { trash: trash.list() };
    const deletePreview = path.match(/^\/api\/trash\/preview\/(projects|tickets|captures|runs)\/([^/]+)$/);
    if (method === 'GET' && deletePreview) return trash.preview(deletePreview[1], deletePreview[2]);
    const deleteMatch = path.match(/^\/api\/(projects|tickets|captures|runs)\/([^/]+)$/);
    if (method === 'DELETE' && deleteMatch) {
      const result = trash.remove(deleteMatch[1], deleteMatch[2], body.fingerprint);
      for (const job of app.queue.list().filter(job => !['completed', 'cancelled'].includes(job.status))) {
        try {
          store.get('tickets', job.ticketId);
        } catch {
          await app.queue.action(job.id, 'cancel');
        }
      }
      return result;
    }
    const restoreTrash = path.match(/^\/api\/trash\/([^/]+)\/restore$/);
    if (method === 'POST' && restoreTrash) return trash.restore(restoreTrash[1]);
    if (method === 'POST' && path === '/api/runs/quote') return quoteRun(body);
    if (method === 'POST' && path === '/api/queue') {
      const job = app.queue.enqueue(body);
      recordControl(store, job.projectId, 'start');
      return job;
    }
    if (method === 'POST' && path === '/api/queue/settings') return app.queue.setPaused(body.paused);
    const queueAction = path.match(/^\/api\/queue\/([^/]+)\/(pause|resume|cancel|approve|estimate)$/);
    if (method === 'POST' && queueAction?.[2] === 'resume') {
      const job = await app.queue.action(queueAction[1], 'resume', body);
      recordControl(store, job.projectId, 'resume');
      return job;
    }
    if (method === 'POST' && queueAction)
      return queueAction[2] === 'estimate'
        ? app.queue.estimate(queueAction[1])
        : app.queue.action(queueAction[1], queueAction[2], body);
    if (method === 'POST' && path === '/api/review/settings') {
      if (hasActive()) throw fail('Finish the active run before changing review settings.', 409);
      if (body?.allowPaidDecisions === true && ['personal', 'work'].includes(body.workspace))
        app.assertProvider(body.workspace, body.provider);
      return saveReviewSettings(store, body);
    }
    if (method === 'POST' && path === '/api/billing/rates/refresh')
      return { results: await refreshAllRates(), rates: billing.rates() };
    if (method === 'POST' && path === '/api/billing/rates') {
      if (hasActive()) throw fail('Finish the active run before changing prices.', 409);
      return { rates: billing.saveRates(body) };
    }
    const objective = path.match(/^\/api\/projects\/([^/]+)\/objectives$/);
    const site = path.match(/^\/api\/projects\/([^/]+)\/private-site$/);
    if (method === 'POST' && site) return app.projectSites.control(site[1], body);
    if (method === 'POST' && objective) return submitObjective(app, objective[1], body);
    const grant = path.match(/^\/api\/projects\/([^/]+)\/allowance$/);
    if (method === 'POST' && grant) return saveProjectAllowance(app, grant[1], body);
    const budgetMatch = path.match(/^\/api\/tickets\/([^/]+)\/budget$/);
    if (method === 'POST' && budgetMatch) {
      const ticket = store.get('tickets', budgetMatch[1]);
      if (findRun(ticket.id)) throw fail('Wait for the active run before changing its budget.', 409);
      const budgetUsd = amount(body.budgetUsd);
      if (budgetUsd < billing.usage(ticket.id).spentUsd)
        throw fail('The budget cannot be lower than recorded spending and reservations.');
      return store.put('tickets', { ...ticket, budgetUsd, budgetSetAt: now(), updatedAt: now() });
    }
    if (method === 'POST' && path === '/api/notifications/read') {
      const keys = body.ids;
      if (!Array.isArray(keys) || keys.length > 1000 || keys.some(key => typeof key !== 'string'))
        throw fail('Choose updates to mark read.');
      store.atomic(() => {
        for (const key of keys) store.put('notifications', { ...store.get('notifications', key), readAt: now() });
      });
      return { ok: true };
    }
    const recommendationMatch = path.match(/^\/api\/tickets\/([^/]+)\/recommendations$/);
    if (method === 'GET' && recommendationMatch) {
      const ticket = store.get('tickets', recommendationMatch[1]);
      const project = store.get('projects', ticket.projectId);
      return { ticketId: ticket.id, updatedAt: ticket.updatedAt, recommendations: await recommend(ticket, project) };
    }
    if (method === 'GET' && path === '/api/models') return { models: await models() };
    return NEXT;
  };
}
