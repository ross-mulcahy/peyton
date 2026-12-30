import { checkedProduct, customerTasks, provedSuite, suiteId } from '../customer-outcome.mjs';
import { provedModuleExamples } from '../module-examples.mjs';
import { exampleBinding, proposalId } from './example-contract.mjs';
import { realpath } from 'node:fs/promises';
import { verificationStamp, verifiedForDependents } from '../autonomy.mjs';
import { scanFolder, treeFingerprint, workspacePaths } from '../ticket-workspace.mjs';
import { fail } from '../store.mjs';

const stale = () =>
  fail('Peyton could not match the delivered files to the independent checks and review. Delivery is on hold.', 409);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// A legacy pass without an observed change cannot establish a new delivery.
export function checkedInteraction(report) {
  const browser = report?.checks?.find(c => c.kind === 'browser-ui' && c.passed);
  return (
    !!report?.passed &&
    ['desktop', 'mobile'].every(name => {
      const screens = browser?.viewports?.filter(v => v.name === name);
      if (screens?.length !== 1 || !screens[0].passed) return false;
      const step = screens[0].outcomeStep;
      return (
        Number.isSafeInteger(step) &&
        step > 1 &&
        browser.checks?.filter(c => c.viewport === name)[step - 1]?.passed === true
      );
    })
  );
}

// Rebuild the chain from the host's records. Acceptance alone, a saved
// completion flag or the worker's own description cannot certify a build.
export function reviewedChain(store, project, row) {
  if (
    project.workspace !== row.workspace ||
    project.id !== row.projectId ||
    !row.ticketIds?.length ||
    new Set(row.ticketIds).size !== row.ticketIds.length
  )
    throw stale();
  const plan = store.get('runs', row.runId);
  if (
    plan.automaticPlan?.objectiveId !== row.id ||
    plan.automaticPlan.exampleBinding !== exampleBinding(row) ||
    plan.automaticPlan.requireExamples !== row.requireExamples ||
    plan.automaticPlan.modulePlan !== row.modulePlan ||
    (row.requireExamples && (!Date.parse(row.examplesApprovedAt) || row.proposal !== proposalId(row, plan))) ||
    !same(plan.importedTicketIds, row.ticketIds) ||
    plan.automaticPlan?.productPlan !== row.productPlan
  )
    throw stale();
  if (row.productPlan || row.productSource || row.product) {
    const source = row.productSource ? store.get('local_settings', row.productSource) : row;
    const run = store.get('runs', source.runId);
    if (
      !project.privateApp ||
      !row.journey ||
      !source.productPlan ||
      source.projectId !== project.id ||
      source.workspace !== project.workspace ||
      (row.productSource && row.repairOf !== source.id) ||
      !run.automaticPlan?.productPlan ||
      run.automaticPlan.objectiveId !== source.id ||
      run.status !== 'succeeded' ||
      run.projectId !== project.id ||
      !run.imported ||
      run.automaticPlan.productPlan !== source.productPlan ||
      !same(checkedProduct(run.result.product, source.productPlan === 'paired'), row.product) ||
      (!row.retainedOutcomes && !same(row.protectedOutcome ?? null, source.protectedOutcome ?? null)) ||
      (source.ownership?.parent &&
        !same(source.retainedOutcomes?.[0] ?? source.protectedOutcome, run.automaticPlan.previousProduct?.outcome))
    )
      throw stale();
  }
  const tickets = row.ticketIds.map(id => store.get('tickets', id));
  const evidence = tickets.map((ticket, i) => {
    const accepted =
      ticket.status === 'done' && ticket.reviews?.at(-1)?.decision === 'accept' && !ticket.workCopy?.revertedAt;
    if (
      ticket.projectId !== project.id ||
      ticket.workspace !== project.workspace ||
      ticket.objectiveId !== row.id ||
      ticket.condition ||
      ticket.workCopy?.status !== 'active' ||
      !verifiedForDependents(accepted ? { ...ticket, status: 'review' } : ticket) ||
      (i && !same(ticket.dependencies, [tickets[i - 1].id]))
    )
      throw stale();
    const runs = store.where('runs', 'ticketId', ticket.id);
    const stamp = verificationStamp(ticket, runs);
    if (
      !stamp ||
      !('tree' in stamp) ||
      !stamp.tree ||
      ['tree', 'reviewRunId', 'buildRunId', 'checksRunId'].some(k => stamp[k] !== ticket.verified[k])
    )
      throw stale();
    const records = [stamp.buildRunId, stamp.checksRunId, stamp.reviewRunId].map(id => runs.find(r => r.id === id));
    if (
      records.some(
        r =>
          r?.projectId !== project.id ||
          (r.workspace ?? r.context?.project?.workspace) !== project.workspace ||
          r.revision !== ticket.revision
      ) ||
      records[1].report.checks.some(c => !c.passed) ||
      (row.journey && i === tickets.length - 1 && !checkedInteraction(records[1].report)) ||
      (row.modulePlan &&
        i === tickets.length - 1 &&
        (!provedModuleExamples(row.moduleExamples, records[1].report.checks) ||
          records[2].reviewOf?.customerSuite !== suiteId(row.moduleExamples))) ||
      (row.product &&
        i === tickets.length - 1 &&
        (!provedSuite(customerTasks(row), records[1].report.checks) ||
          (row.retainedOutcomes && records[2].reviewOf?.customerSuite !== suiteId(customerTasks(row)))))
    )
      throw stale();
    return {
      ticketId: ticket.id,
      revision: ticket.revision,
      tree: stamp.tree,
      buildRunId: stamp.buildRunId,
      checksRunId: stamp.checksRunId,
      reviewRunId: stamp.reviewRunId
    };
  });
  return { tickets, evidence };
}

export async function verifyObjective(app, row, guard) {
  const { store, dataDir } = app;
  guard();
  const project = store.get('projects', row.projectId);
  const { tickets, evidence } = reviewedChain(store, project, row);
  const last = tickets.at(-1);
  const path = workspacePaths(dataDir, project.id, last.id, project.path).tree;
  if (path !== last.workCopy.path || (await realpath(path)) !== path) throw stale();
  app.workProfile?.checkFolder(path);
  const tree = treeFingerprint(await scanFolder(path, { goal: !!row.journey }));
  guard();
  if (
    tree !== last.verified.tree ||
    !same(project, store.get('projects', project.id)) ||
    tickets.some(t => !same(t, store.get('tickets', t.id))) ||
    !same(evidence, reviewedChain(store, project, row).evidence)
  )
    throw stale();
  return evidence;
}
