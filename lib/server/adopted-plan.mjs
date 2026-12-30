import { checkedModuleExamples, completeModuleExamples } from '../module-examples.mjs';
import { adoptionFiles } from '../adoption.mjs';
import { proposalId } from './example-contract.mjs';
import { requirePrivateAccess } from '../private-access.mjs';
import { customerTasks, checkedProduct } from '../customer-outcome.mjs';
import { objectiveApproval } from './objectives.mjs';
import { createHash } from 'node:crypto';
import { reviewSettings } from '../code-review.mjs';
import { projectGrant } from '../project-allowance.mjs';
import { capabilities } from '../providers.mjs';
import { fail } from '../store.mjs';
import { validateResult } from '../workers.mjs';

// A scope quote for drafts alone can never authorize ticket creation or edits.
// Recheck the exact approval at reservation and again after the planner returns.
export function planApproval(app, run, projectId, grantId, connection) {
  if (grantId === undefined) return undefined;
  const { store } = app;
  const project = store.get('projects', projectId);
  const grant = projectGrant(store, projectId);
  const review = reviewSettings(store, project.workspace);
  if (
    run.type !== 'scope' ||
    run.goal ||
    !project.adoption ||
    project.autonomy !== 'L3' ||
    project.isolation !== 'ticket' ||
    project.folderAccess?.mode !== 'read-write' ||
    project.folderAccess.path !== project.path ||
    !project.testProfile?.enabled ||
    !project.testProfile.commands?.length ||
    !grant ||
    grant.grantId !== grantId ||
    grant.workspace !== project.workspace ||
    grant.isolation !== project.isolation ||
    grant.path !== project.path ||
    grant.provider !== run.provider ||
    grant.model !== run.model ||
    !capabilities(run.provider).toolLoop ||
    !app.allowedProviders(project.workspace).includes(run.provider) ||
    !review.enabled ||
    review.provider !== run.provider ||
    !(review.deepseekMaxUsdPerTicket > 0)
  )
    throw fail(
      'Use an adopted L3 project with writable ticket copies, checks, a matching coding allowance and a funded independent reviewer.',
      409
    );
  const status = connection.publicStatus(run.provider);
  if (
    !status.available ||
    !status.lastCheck?.ok ||
    status.lastCheck.creditAvailable === false ||
    status.lastCheck.at !== grant.checkedAt ||
    status.model !== grant.model ||
    !(Date.parse(grant.expiresAt) > Date.now()) ||
    JSON.stringify(app.billing.confirmedRate(grant.model)) !== JSON.stringify(grant.rate)
  )
    throw fail('Check the connection and renew the project allowance first.', 409);
  if (
    app.queue.preferences().paused ||
    app.autopilot.status(projectId)?.status === 'running' ||
    store.where('tickets', 'projectId', projectId).some(t => t.status !== 'done') ||
    store.all('queue').some(j => j.projectId === projectId && !['cancelled', 'completed'].includes(j.status))
  )
    throw fail('Automatic planning needs an unpaused project with no other open tickets or queued work.', 409);
  return { grantId, signature: createHash('sha256').update(JSON.stringify({ project, grant, review })).digest('hex') };
}

// Read only screened project documentation, never put it in a run or ticket.
// Refresh it on approval so a changed rule cannot silently reuse the proposal.
export async function calculationReadme(app, run) {
  if (!run.automaticPlan?.modulePlan) return '';
  try {
    const project = app.store.get('projects', run.projectId);
    if (
      !project.adoption ||
      project.path !== run.context.project.path ||
      project.folderAccess?.path !== project.path ||
      project.folderAccess.mode !== 'read-write'
    )
      return null;
    app.workProfile?.checkFolder(project.path);
    const files = await adoptionFiles(project.path, app.dataDir);
    return [...files].find(([name]) => /^readme(?:\.md)?$/i.test(name))?.[1].data.toString('utf8') ?? '';
  } catch {
    return null;
  }
}

export function startAdoptedPlan(app, run, connection, confirmed = '', readme = '') {
  const { store } = app;
  try {
    store.atomic(() => {
      const current = store.get('runs', run.id);
      if (current.imported || current.status !== 'succeeded' || current.billing?.uncertain)
        throw fail('The plan was already imported or its cost is unresolved.', 409);
      const key = current.automaticPlan.objectiveId;
      const approval = key
        ? objectiveApproval(app, current, key, connection)
        : planApproval(app, current, current.projectId, current.automaticPlan.grantId, connection);
      if (!approval || approval.signature !== current.automaticPlan.signature)
        throw fail('The project or its spending settings changed during planning.', 409);
      const project = store.get('projects', current.projectId);
      const proposed = validateResult(current.result, 'scope', null, !!approval.productPlan, !!approval.modulePlan);
      const product = approval.productPlan ? proposed.product : key ? store.get('local_settings', key).product : null;
      if (approval.managedUpgrade && proposed.tickets.length !== 1)
        throw fail('A managed improvement requires one ticket.', 409);
      if (approval.repairOf && proposed.tickets.length !== 1)
        throw fail('Automatic recovery permits only one repair ticket.', 409);
      if (key && (approval.productPlan || approval.modulePlan)) {
        const row = store.get('local_settings', key);
        let examples;
        if (approval.modulePlan) {
          if (readme == null) throw fail('Peyton could not check the calculation rules in the project.', 409);
          const proposedSuite = completeModuleExamples(proposed.moduleExamples, row.brief, readme);
          const previous = store
            .where('local_settings', 'projectId', project.id)
            .findLast(h => h.status === 'delivered' && h.workspace === row.workspace && h.modulePlan);
          if (previous && (previous.provider !== row.provider || !previous.moduleExamples?.length))
            throw fail('Review the existing examples in the original project first.', 409);
          const all = [...proposedSuite, ...(previous?.moduleExamples ?? [])];
          examples = {
            moduleExamples: checkedModuleExamples([...new Map(all.map(c => [JSON.stringify(c), c])).values()], true)
          };
        } else {
          examples = { product };
          checkedProduct(product, true, row.brief, row.retainedOutcomes);
          for (const task of [product.outcome, product.alternative])
            if (!task.steps.some(s => s.action === 'secondSession')) requirePrivateAccess(task.task);
        }
        if (approval.requireExamples) {
          const proposal = proposalId({ ...row, ...examples }, current);
          const at = new Date().toISOString();
          if (!confirmed && row.status === 'planning') {
            store.put('local_settings', { ...row, ...examples, status: 'awaiting_examples', proposal, updatedAt: at });
            return;
          }
          if (
            row.status !== 'awaiting_examples' ||
            proposal !== confirmed ||
            proposal !== row.proposal ||
            proposal !== proposalId(row, current)
          )
            throw fail('Review the current examples before building.', 409);
          store.put('local_settings', { ...row, examplesApprovedAt: at });
        }
      }
      const importedTicketIds = [];
      for (const draft of proposed.tickets) {
        // No assignments, budgets, folder access or other authority from model output.
        const ticket = store.newTicket(project, {
          title: draft.title,
          requirements:
            product && !approval.exampleBinding && importedTicketIds.length === proposed.tickets.length - 1
              ? draft.requirements +
                '\nCustomer example checked separately by Peyton. Implement these controls and exact output. Keep all existing tests.\n' +
                JSON.stringify(customerTasks({ ...store.get('local_settings', key), product }))
              : draft.requirements,
          acceptance: draft.acceptance,
          riskFirst: draft.riskFirst,
          phases: ['Build'],
          provider: current.provider
        });
        const parent = importedTicketIds.at(-1) ?? approval.prior?.id;
        if (parent || key)
          store.put('tickets', {
            ...ticket,
            dependencies: parent ? [parent] : [],
            ...(key ? { objectiveId: key, objectiveGrant: approval.grantId } : {}),
            ...(approval.journey && importedTicketIds.length === proposed.tickets.length - 1
              ? { objectiveJourney: approval.journey }
              : {})
          });
        importedTicketIds.push(ticket.id);
      }
      store.put('runs', { ...current, imported: true, importedTicketIds });
      if (key)
        store.put('local_settings', {
          ...store.get('local_settings', key),
          status: 'building',
          ...(product ? { product } : {}),
          ticketIds: importedTicketIds,
          updatedAt: new Date().toISOString()
        });
      app.autopilot.start(project.id);
    });
  } catch (error) {
    if (confirmed) throw error;
    const current = store.get('runs', run.id);
    if (!current.imported)
      store.put('runs', {
        ...current,
        planHold: error.status ? error.message : 'Automatic start failed. Review the saved drafts.'
      });
  }
}
