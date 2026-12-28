import { stepCriteria } from './build-steps.mjs';
import { checkGoalPlan, goalTicketLimit } from './goal-plan.mjs';
import { fail } from './store.mjs';

// Only a feature selected by the host's roadmap can request this treatment.
export const roadmapRequest = Symbol('roadmapRequest');
const maxSplits = 4;
const changed = () => fail('The recorded goal restructuring has changed.', 409);
export const canSplitGoalTicket = draft =>
  draft.concurrent == null && draft.parallel == null && !draft.riskFirst?.trim();

function large(criteria) {
  return criteria.length > 8 && criteria.every((line, i) => line.startsWith('AC' + (i + 1) + ':'));
}

// A new prerequisite is additive. The original owner still owes the whole
// contract, including all of the original criteria, at its integration gate.
function prerequisite(draft, reason) {
  const criteria = stepCriteria(draft);
  let title, requirements, acceptance;
  if (reason === 'large' && large(criteria)) {
    title = 'First slice';
    requirements =
      'Implement and test the first slice below. The following ticket completes the remaining criteria and verifies the whole contract.';
    acceptance = criteria.slice(0, Math.floor(criteria.length / 2)).join('\n');
  } else if (reason === 'roadmap') {
    title = 'Foundation';
    requirements =
      'Implement the smallest reusable behavior underlying this feature in a separate module with offline tests. Preserve current entry points and storage. The next ticket owns wiring, UI, documentation and the complete feature.';
    acceptance =
      'AC1: A reusable module implements underlying feature behavior with executable tests for normal and boundary cases.\nAC2: Existing behavior and regression tests remain intact.';
  } else if (reason === 'recovery') {
    title = 'Regression coverage';
    requirements =
      'The prerequisite work needed repeated repairs. Protect the verified behavior with a new regression test for an uncovered boundary case before adding the next feature. Preserve existing tests and behavior. The following ticket implements the feature.';
    acceptance =
      'AC1: An additional executable regression test exercises a boundary case of the repaired behavior and passes with the existing suite.';
  } else throw changed();
  return {
    title: (title + ' · ' + draft.title).slice(0, 200),
    requirements:
      requirements +
      ' Add at least one new discoverable test, increasing the passing test count above the inherited suite.\nContext for the following ticket only:\n' +
      draft.requirements,
    acceptance,
    riskFirst: '',
    phases: ['Build']
  };
}

// Rebuild from the immutable scope response, never from mutable queue text.
// Every incoming edge moves to the new prerequisite and every outgoing edge
// stays with the original integration owner, even across a fan-out or join.
function expand(drafts, changes) {
  if (changes.length > maxSplits) throw changed();
  const tickets = [],
    completed = [0];
  // Share one gate between eligible, unsplit siblings with exactly the
  // same inputs. Other joins keep every one of their original parents.
  const gates = new Map();
  let used = 0;
  for (const [i, draft] of drafts.entries()) {
    const change = changes[used];
    const key = draft.dependsOn?.toSorted((a, b) => a - b).join(',');
    let edges = draft.dependsOn ? { dependsOn: draft.dependsOn.map(n => completed[n]) } : {};
    if (change?.original === i + 1) {
      if (
        !canSplitGoalTicket(draft) ||
        (change.reason === 'roadmap' && drafts.length !== 1) ||
        (change.reason === 'recovery' && (i === 0 || key === '' || gates.has(key)))
      )
        throw changed();
      tickets.push({ ...prerequisite(draft, change.reason), ...edges });
      if (draft.dependsOn) edges = { dependsOn: [tickets.length] };
      if (change.reason === 'recovery' && key) gates.set(key, tickets.length);
      used++;
    } else if (canSplitGoalTicket(draft) && gates.has(key)) {
      edges = { dependsOn: [gates.get(key)] };
    }
    tickets.push({ ...draft, ...edges });
    completed.push(tickets.length);
  }
  if (used !== changes.length) throw changed();
  return tickets;
}

export function executionTickets(plan) {
  if (!plan.restructures?.length) return plan.result?.tickets;
  const tickets = expand(plan.result.tickets, plan.restructures);
  if (
    tickets.length !== plan.importedTicketIds.length ||
    plan.restructures.some((change, i) => {
      const index = change.original - 1 + i;
      return (
        change.prepId !== plan.importedTicketIds[index] || change.integrationId !== plan.importedTicketIds[index + 1]
      );
    })
  )
    throw changed();
  return tickets;
}

export function checkExecutionPlan(plan, mission, project) {
  checkGoalPlan(plan.result, project);
  if (
    JSON.stringify(plan.restructures) !== JSON.stringify(mission.restructures) ||
    (plan.restructures?.some(c => c.reason === 'roadmap') && !project.goalRoadmapFeature)
  )
    throw changed();
  const tickets = executionTickets(plan);
  if (plan.restructures?.length) checkGoalPlan({ tickets }, project);
  return tickets;
}

export function identifyChanges(changes, ids) {
  if (!changes.length) return {};
  return {
    restructures: changes.map(({ original, reason }, i) => ({
      original,
      reason,
      prepId: ids[original + i - 1],
      integrationId: ids[original + i]
    }))
  };
}

// Reserve space for both construction and review. This is a conservative
// admission check only. No expansion changes the mission's usage or limits.
export function proposeSplit(run, project, changes, original, reason, spent, finished = 0) {
  const size = run.result.tickets.length + changes.length + 1;
  const pending = size - finished;
  if (
    changes.length >= maxSplits ||
    size > goalTicketLimit ||
    !(run.goal.maxTokens - spent >= pending * 100000) ||
    !(Date.parse(run.startedAt) + run.goal.maxMinutes * 60000 - Date.now() >= pending * 60000)
  )
    return;
  const next = [...changes, { original, reason }].sort((a, b) => a.original - b.original);
  try {
    const tickets = expand(run.result.tickets, next);
    checkGoalPlan({ tickets }, project);
    return { tickets, changes: next };
  } catch (error) {
    // Don't invalidate a valid original plan if there isn't room for
    // extra context or a longer dependency contract.
    if (![400, 409].includes(error.status)) throw error;
  }
}

export function structureGoal(run, project, spent) {
  const { tickets } = checkGoalPlan(run.result, project);
  let proposal = { tickets, changes: [] };
  for (const [i, draft] of tickets.entries()) {
    if (!canSplitGoalTicket(draft)) continue;
    const roadmap = project.goalRoadmapFeature && tickets.length === 1;
    if (!roadmap && !large(stepCriteria(draft))) continue;
    proposal = proposeSplit(run, project, proposal.changes, i + 1, roadmap ? 'roadmap' : 'large', spent) ?? proposal;
  }
  return proposal;
}
