import { customerProfile, customerTasks, outcomeId, suiteId } from '../customer-outcome.mjs';
import { examplesForUpdate } from '../../public/customer-examples.js';
import { fail, now } from '../store.mjs';

const changed = () => fail('The example or its approval changed. Review the current examples before submitting.', 409);

// A host-created snapshot belongs to the new goal. Never rewrite a
// delivered plan, its review, or the examples monitoring the active app.
export function inheritExamples(history, parent, request = undefined) {
  const retainedOutcomes = examplesForUpdate(history, parent);
  if (!retainedOutcomes) throw changed();
  const result = { examplesFrom: parent.id, retainedOutcomes };
  if (request === undefined) return result;
  if (!request?.original || request.approved !== true || !['retire', 'replace'].includes(request.action))
    throw changed();
  const index = retainedOutcomes.findIndex(task => outcomeId(task) === outcomeId(request.original));
  if (index < 0) throw changed();
  const original = retainedOutcomes[index];
  const decision = {
    action: request.action,
    original,
    deliveryId: parent.id,
    deliveryAt: parent.updatedAt,
    approvedAt: now()
  };
  if (request.action === 'retire') {
    if (request.expected !== undefined) throw changed();
    retainedOutcomes.splice(index, 1);
    return { ...result, exampleChange: decision };
  }
  const replacement = structuredClone(original);
  replacement.steps.at(-1).value = request.expected;
  customerProfile(replacement);
  if (retainedOutcomes.some(task => outcomeId(task) === outcomeId(replacement))) throw changed();
  retainedOutcomes[index] = replacement;
  return { ...result, exampleChange: { ...decision, replacement } };
}

// A saved scope reservation and the completed delivery must refer to the
// very same inheritance and customer decision, even on a later repair.
export function exampleBinding(row) {
  if (row.retainedOutcomes === undefined && !row.exampleChange && !row.examplesFrom) return undefined;
  return outcomeId({ from: row.examplesFrom, examples: row.retainedOutcomes, change: row.exampleChange });
}

// Extend the worker's copy only. A growing suite must never be truncated
// by the editable 20,000-character ticket field or lost during a revision.
export function ticketExamples(store, ticket) {
  if (!ticket?.objectiveId) return { ticket };
  const row = store.get('local_settings', ticket.objectiveId);
  if (row.modulePlan && row.ticketIds?.at(-1) === ticket.id) {
    if (!row.moduleExamples?.length || row.projectId !== ticket.projectId || row.workspace !== ticket.workspace)
      throw changed();
    return {
      ticket: {
        ...ticket,
        requirements:
          ticket.requirements +
          '\nPeyton independently checks the following approved examples. Preserve the public interface.\n' +
          JSON.stringify(row.moduleExamples)
      },
      customerSuite: suiteId(row.moduleExamples)
    };
  }
  if (!ticket.objectiveJourney || !row.product || !row.retainedOutcomes) return { ticket };
  if (row.projectId !== ticket.projectId || row.workspace !== ticket.workspace || row.ticketIds?.at(-1) !== ticket.id)
    throw changed();
  const tasks = customerTasks(row);
  return {
    ticket: {
      ...ticket,
      requirements:
        ticket.requirements +
        '\nCustomer example checked separately by Peyton. Implement these controls and exact output. Keep all existing tests.\n' +
        JSON.stringify(tasks)
    },
    customerSuite: suiteId(tasks)
  };
}

export function proposalId(row, run) {
  return outcomeId({
    project: row.projectId,
    workspace: row.workspace,
    id: row.id,
    brief: row.brief,
    run: run.id,
    signature: run.automaticPlan.signature,
    result: run.result,
    tasks: row.moduleExamples ?? customerTasks(row)
  });
}
