import { createHash } from 'node:crypto';
import { stepCriteria } from './build-steps.mjs';
import { validateGoalPaths } from './goal-files.mjs';
import { fail, choice } from './store.mjs';

export const goalTicketLimit = 32;
export const goalModuleTaskLimit = 4000;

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
  // Bind the assignment without copying a worker's private instructions into
  // the ticket. An exclusive file list for one programmer must never restrict
  // subsequent repairs, the integrator or the independent reviewer.
  let contract = '';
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
  return { title: draft.title, requirements, acceptance, riskFirst: draft.riskFirst, phases: ['Build'] };
}

export function checkGoalPlan(result, project) {
  if (!result.tickets.length || result.tickets.length > goalTicketLimit) throw fail('Invalid goal plan size.');
  const assigned = new Set();
  for (const [i, draft] of result.tickets.entries()) {
    goalDraft(draft, i === result.tickets.length - 1, project);
    for (const path of draft.parallel?.paths ?? []) {
      if (assigned.has(path.toLowerCase())) throw fail('Each parallel module needs new files unique to its ticket.');
      assigned.add(path.toLowerCase());
    }
  }
  return result;
}
