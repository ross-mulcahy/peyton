import { createHash } from 'node:crypto';
import { parseJourney } from './goal-browser.mjs';
import { fail } from './store.mjs';

const actions = ['click', 'fill', 'select', 'check', 'uncheck', 'text'];
const string = { type: 'string' };
const record = properties => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
  additionalProperties: false
});
export const productSchema = record({
  outcome: record({
    task: string,
    steps: {
      type: 'array',
      items: record({ action: { type: 'string', enum: actions }, testId: string, value: string })
    }
  }),
  ideas: {
    type: 'array',
    items: record({
      change: string,
      benefit: string,
      measure: string,
      focus: { type: 'string', enum: ['reliability', 'usability'] }
    })
  }
});

export const productRules =
  'CUSTOMER TEST: Before coding, independently choose one concrete example of the requested result, especially the new behavior on feedback. Use synthetic values only. In product.outcome give a plain-language task and 2–10 steps using simple data-testid names. Start from a clean page. Finish with one text assertion for the EXACT entire visible text of a dedicated output element that changes after interaction. Never assert a label, focus, echoed input, existing text or a loading state. Use an empty value for clicks and checkboxes. Keep each field within 180 characters. Specify required controls, data-testid names and visible wording in the final ticket so they stay compatible with prior controls. This is separate from the builder’s own tests. In product.ideas propose one or two distinct, specific future improvements tied to this goal. Describe customer benefit and how to test it, each within 180 characters. Do not assume usage data or add these to this build.\n';

// Only pass the previous synthetic example and product decisions to the
// next planner in the same project and provider. Never send live page data.
export function priorProduct(history, row) {
  const local = history.filter(
    h =>
      h.projectId === row.projectId &&
      h.workspace === row.workspace &&
      h.provider === row.provider &&
      h.verifiedAt &&
      h.product
  );
  const previous = local.find(h => h.id === row.feedbackFor);
  if (!previous) return null;
  const dismissed = local
    .flatMap(h => (h.dismissedIdeas ?? []).map(d => h.product.ideas[d.index]?.change))
    .filter(Boolean)
    .slice(-6);
  return { outcome: previous.product.outcome, accepted: !!previous.acceptedAt, dismissed };
}

const plain = s => typeof s === 'string' && s.trim() === s && s.length > 0 && s.length <= 180 && !/[\p{Cc}]/u.test(s);
const keys = (item, names) =>
  item &&
  typeof item === 'object' &&
  !Array.isArray(item) &&
  Object.keys(item).length === names.length &&
  names.every(k => Object.hasOwn(item, k));

export function customerProfile(outcome) {
  const steps = outcome?.steps;
  if (
    !keys(outcome, ['task', 'steps']) ||
    !plain(outcome.task) ||
    !Array.isArray(steps) ||
    steps.length < 2 ||
    steps.length > 10 ||
    !steps.every(
      (s, i) =>
        keys(s, ['action', 'testId', 'value']) &&
        actions.includes(s.action) &&
        (s.action === 'text') === (i === steps.length - 1) &&
        typeof s.testId === 'string' &&
        /^[a-zA-Z0-9_-]{1,60}$/.test(s.testId) &&
        (s.action === 'fill'
          ? s.value === '' || plain(s.value)
          : ['text', 'select'].includes(s.action)
            ? plain(s.value)
            : s.value === '')
    ) ||
    steps
      .slice(0, -1)
      .some(
        s =>
          s.testId === steps.at(-1).testId || (['fill', 'select'].includes(s.action) && s.value === steps.at(-1).value)
      )
  )
    throw fail(
      'Supply a short customer task with 2–10 testId actions and one exact final text assertion on a separate output. Use synthetic inputs, not an echo.',
      409
    );
  return parseJourney(JSON.stringify({ steps }));
}

export function checkedProduct(product) {
  customerProfile(product?.outcome);
  if (
    !keys(product, ['outcome', 'ideas']) ||
    !Array.isArray(product.ideas) ||
    product.ideas.length < 1 ||
    product.ideas.length > 2 ||
    !product.ideas.every(
      r =>
        keys(r, ['focus', 'change', 'benefit', 'measure']) &&
        ['reliability', 'usability'].includes(r.focus) &&
        [r.change, r.benefit, r.measure].every(plain)
    ) ||
    new Set(product.ideas.map(r => r.change.toLowerCase())).size !== product.ideas.length
  )
    throw fail(
      'Include one or two distinct product ideas with a change, benefit and measurable test, each up to 180 characters.',
      409
    );
  return product;
}

export const outcomeId = outcome => createHash('sha256').update(JSON.stringify(outcome)).digest('hex');

export function provedOutcome(outcome, check) {
  const steps = customerProfile(outcome).steps.length;
  return (
    check?.kind === 'customer-outcome' &&
    check.passed === true &&
    check.digest === outcomeId(outcome) &&
    check.screens?.length === 2 &&
    ['desktop', 'mobile'].every(name => check.screens.some(s => s.name === name && s.step === steps))
  );
}
export function outcomeCheck(outcome, result) {
  const steps = customerProfile(outcome).steps.length;
  const screens = ['desktop', 'mobile'].map(name => {
    const v = result.viewports?.filter(v => v.name === name);
    const checks = result.checks?.filter(c => c.viewport === name);
    return {
      name,
      step:
        v?.length === 1 && v[0].passed && checks?.length === steps && checks.every(c => c.passed) ? v[0].outcomeStep : 0
    };
  });
  const missed = screens.find(s => s.step !== steps);
  const passed = result.passed === true && !missed;
  return {
    kind: 'customer-outcome',
    name: 'Customer task',
    digest: outcomeId(outcome),
    passed,
    screens,
    ...(!passed
      ? {
          error:
            'The independent customer task did not pass on ' +
            (missed?.name ?? 'both screens') +
            '. Repair the app to meet the original example. Keep the tests intact. Expected exact visible text: ' +
            outcome.steps.at(-1).value
        }
      : {})
  };
}
