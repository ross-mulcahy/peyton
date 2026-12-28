import { createHash } from 'node:crypto';
import { stepCriteria } from './build-steps.mjs';
import { validateGoalPaths } from './goal-files.mjs';
import { fail, choice } from './store.mjs';

export const goalTicketLimit = 64;
export const goalWorkerLimit = 16;
export const goalModuleTaskLimit = 4000;

// The planner uses one-based positions. Only earlier tickets can be
// prerequisites, so every accepted graph is acyclic by construction.
function graphParents(draft, earlier = goalTicketLimit - 1) {
  const parents = draft.dependsOn;
  if (draft.parallel != null) throw fail('Use parallel=null on every ticket with explicit dependencies.');
  if (
    !Array.isArray(parents) ||
    parents.length > earlier ||
    new Set(parents).size !== parents.length ||
    ![...parents].every(n => Number.isInteger(n) && n >= 1 && n <= earlier)
  )
    throw fail(
      'Give every ticket a dependsOn array of distinct earlier ticket numbers, starting at 1. Use [] for roots.'
    );
  return parents.toSorted((a, b) => a - b);
}

// Called with the plan in its original order and either a complete ID list
// or just the IDs already imported. Siblings start from the same snapshot.
export function goalDependencies(drafts, ids, i) {
  if (!Number.isInteger(i) || i < 0 || !drafts[i] || ids.length < i) throw fail('Missing goal ticket or dependency.');
  if (drafts[0].dependsOn != null || drafts[i].dependsOn != null)
    return graphParents(drafts[i], i).map(n => ids[n - 1]);
  if (drafts[i - 1]?.concurrent != null) {
    if (drafts[i].concurrent != null) return i === 1 ? [] : [ids[i - 2]];
    if (drafts[i - 2]?.concurrent == null) throw fail('Missing concurrent ticket partner.');
    return [ids[i - 2], ids[i - 1]];
  }
  return i === 0 ? [] : [ids[i - 1]];
}

function concurrentPaths(draft, final, project) {
  const assignment = draft.concurrent;
  if (
    final ||
    draft.parallel != null ||
    draft.riskFirst?.trim() ||
    typeof assignment !== 'object' ||
    Array.isArray(assignment) ||
    Object.keys(assignment).some(key => key !== 'paths')
  )
    throw fail(
      'Use concurrent only on independent tickets before integration, with paths, parallel=null and no riskFirst.'
    );
  const paths = validateGoalPaths(assignment.paths);
  const python = project.goalRuntime === 'python';
  const isTest = path =>
    python
      ? /(?:^|\/)test\w*\.py$/.test(path)
      : /(?:^|\/)(?:test\/.+|test|test-[^/]+|[^/]+[._-]test)\.[cm]?js$/.test(path);
  if (
    !paths.some(isTest) ||
    !paths.some(path => !isTest(path) && (python ? path.endsWith('.py') : /\.(?:[cm]?js|css)$/.test(path)))
  )
    throw fail(
      'Each concurrent ticket needs 2–3 new files including production code and a discoverable regression test.'
    );
  return paths;
}

// The customer can describe the product without choosing a runner. Feedback
// inherits the verified product's runtime, even if the feedback mentions another.
export function goalProduct(goal, requested = 'auto', previous = null) {
  choice(requested, ['auto', 'node', 'python', 'web'], 'product type');
  if (previous) return { goalRuntime: previous.goalRuntime ?? 'node', goalWeb: previous.goalWeb === true };
  const python =
    requested === 'python' ||
    (requested === 'auto' && /\bpython(?:3| 3)?\b/i.test(goal) && !/\bnode(?:\.js)?\b/i.test(goal));
  const web =
    requested === 'web' ||
    (requested === 'auto' &&
      !python &&
      /\b(?:web[ -]?app(?:lication)?|website|browser[ -]based|static (?:site|dashboard|page)|landing page|web (?:page|dashboard|interface))\b/i.test(
        goal
      ));
  return { goalRuntime: python ? 'python' : 'node', goalWeb: web };
}

export function goalDraft(draft, final, project) {
  const criteria = stepCriteria(draft);
  if (!criteria.length || criteria.length > 39 || !draft.requirements.trim())
    throw fail('Every implementation ticket needs requirements and 1–39 observable acceptance criteria.');
  let contract = '';
  let concurrent;
  const graph = draft.dependsOn != null;
  if (graph) {
    const parents = graphParents(draft);
    contract =
      '\nDirect prerequisites in the plan (1-based): ' +
      (parents.join(', ') || 'none, start from the initial source') +
      '.';
  }
  if (draft.concurrent != null) {
    const paths = concurrentPaths(draft, final, project);
    concurrent = { paths };
    contract +=
      '\nIndependent ticket. Create exactly these new files: ' +
      paths.join(', ') +
      '. This ownership applies to every attempt and repair of this ticket only. Preserve all inherited files and tests. ' +
      'Implement and independently test the specified API against the common starting copy. ' +
      'Review this ticket on its own implementation, API and executable tests. ' +
      (graph
        ? 'A later integration ticket owns shared wiring and end-to-end testing.'
        : 'The following integration ticket owns shared code, wiring and end-to-end testing.');
  }
  // A module assignment, unlike a concurrent ticket, ends after one turn.
  // Keep the module worker's private instructions out of later repairs.
  if (draft.parallel != null) {
    const module = draft.parallel;
    if (
      typeof module !== 'object' ||
      Array.isArray(module) ||
      Object.keys(module).some(key => !['task', 'paths'].includes(key)) ||
      typeof module.task !== 'string' ||
      !module.task.trim() ||
      module.task.length > goalModuleTaskLimit ||
      draft.riskFirst?.trim()
    )
      throw fail(
        'Use parallel=null or give paths and a self-contained module task of 1–4000 characters with an empty riskFirst.'
      );
    const paths = validateGoalPaths(module.paths);
    const digest = createHash('sha256').update(module.task).digest('hex');
    contract =
      '\nRequired module files within the complete ticket: ' +
      paths.join(', ') +
      '. The integration programmer owns the whole ticket, including shared code and tests. Module assignment fingerprint: ' +
      digest;
  }
  if (final)
    criteria.push(
      'AC' +
        (criteria.length + 1) +
        ': The complete product meets the original goal through its real entry point, with a runnable regression test and README.md launch instructions.' +
        (project.goalWeb ? ' Exercise a real user flow at desktop and mobile widths using peyton.browser.json.' : '')
    );
  const requirements =
    draft.requirements + contract + (final ? '\nFull customer goal (verbatim)\n' + project.brief : '');
  const acceptance = criteria.join('\n');
  if (requirements.length > 20000 || acceptance.length > 20000)
    throw fail('Shorten the plan. Leave room for the original goal and final product checks.');
  return {
    title: draft.title,
    requirements,
    acceptance,
    riskFirst: draft.riskFirst,
    phases: ['Build'],
    ...(graph ? { goalGraph: true } : {}),
    ...(concurrent ? { concurrent } : {})
  };
}

export function checkGoalPlan(result, project) {
  if (!result.tickets.length || result.tickets.length > goalTicketLimit) throw fail('Invalid goal plan size.');
  const assigned = new Map();
  const graph = result.tickets.some(draft => draft.dependsOn != null);
  const referenced = new Set();
  let siblings = 0;
  for (const [i, draft] of result.tickets.entries()) {
    if (graph) for (const n of graphParents(draft, i)) referenced.add(n);
    goalDraft(draft, i === result.tickets.length - 1, project);
    if (!graph) {
      if (draft.concurrent != null) siblings++;
      else if (siblings === 2) siblings = 0;
      if (siblings > 2 || (siblings === 1 && draft.concurrent == null))
        throw fail('Use exactly two adjacent concurrent tickets followed by a normal integration ticket.');
    }
    for (const path of draft.concurrent?.paths ?? draft.parallel?.paths ?? []) {
      // Check directory casing across tickets, including the two separate
      // working copies that will later be joined on one filesystem.
      let prefix = '';
      for (const part of path.split('/')) {
        prefix += part;
        const key = prefix.toLowerCase();
        if (assigned.has(key) && (prefix === path || assigned.get(key) !== prefix))
          throw fail('Assigned files must be unique across tickets and agree on directory casing.');
        assigned.set(key, prefix);
        prefix += '/';
      }
    }
  }
  // With strictly backward references, every non-final ticket being used
  // by a later ticket is equivalent to all work reaching the final build.
  if (graph && referenced.size !== result.tickets.length - 1)
    throw fail('The final ticket must depend directly or indirectly on every earlier ticket.');
  return result;
}
