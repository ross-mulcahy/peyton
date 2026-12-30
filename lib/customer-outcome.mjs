import { createHash } from 'node:crypto';
import { parseJourney } from './goal-browser.mjs';
import { fail } from './store.mjs';
import { customerTasks } from '../public/customer-examples.js';
export { customerTasks };

const controls = ['nextDay', 'secondSession', 'firstSession'];
const actions = [...controls, 'click', 'fill', 'select', 'check', 'uncheck', 'reload', 'text'];
const string = { type: 'string' };
const record = properties => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
  additionalProperties: false
});
const scenario = record({
  task: string,
  steps: {
    type: 'array',
    items: record({ action: { type: 'string', enum: actions }, testId: string, value: string })
  }
});
export const productSchema = record({
  outcome: scenario,
  alternative: scenario,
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
  'CUSTOMER TEST: Before coding, independently choose two examples of the requested result, especially the new behavior on feedback. Use synthetic values only. Use product.outcome for the main case and product.alternative for a boundary, invalid input or second workflow. Explain inputs and results in plain language. Use different interactions or inputs and different expected text. Include fractional inputs and halfway values for decimal rounding, compute totals before rounding and check invalid bounds. For time-dependent tasks use nextDay to advance the test date and reload, recording a change before and between two nextDay steps for yesterday so an all-history count will fail. For stale edits use secondSession for a separate editor, firstSession to return, and switch between them. Open both before saving, keep the first save, warn and preserve the stale draft, then reload the first session and verify its original content. Use empty testId and value for these session and calendar steps. These actions belong only to customer examples. They do not enable shared access. The customer will review the proposed examples before the initial build. When saving data, verify persistence with a reload after saving (empty testId and value), then assert restored text. In EACH give a plain-language task and 2–10 steps using simple data-testid names. Start from a clean page. Finish with one text assertion for the EXACT entire visible text of a dedicated output element that changes after interaction. Never assert a label, focus, echoed input, existing text or a loading state. Use an empty value for clicks and checkboxes. Keep each field within 180 characters. Specify required controls, data-testid names and visible wording in the final ticket so they stay compatible with prior controls. This is separate from the builder’s own tests. In product.ideas propose one or two distinct, specific future improvements tied to this goal. Describe customer benefit and how to test it, each within 180 characters. Do not assume usage data or add these to this build.\n';

// Only pass synthetic examples and product decisions to the next planner
// in the same project and provider. Never send live page data.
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
  const [outcome, ...additional] = row.retainedOutcomes ?? [previous.product.outcome];
  return { outcome, ...(additional.length ? { additional } : {}), accepted: !!previous.acceptedAt, dismissed };
}

const plain = s => typeof s === 'string' && s.trim() === s && s.length > 0 && s.length <= 180 && !/[\p{Cc}]/u.test(s);
const keys = (item, names) =>
  item &&
  typeof item === 'object' &&
  !Array.isArray(item) &&
  Object.keys(item).length === names.length &&
  names.every(k => Object.hasOwn(item, k));

// A file, HTTP request or copied object cannot opt into the host-only controls.
const verifiedProfiles = new WeakSet();
export const isCustomerProfile = profile => verifiedProfiles.has(profile);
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
        (s.action !== 'reload' || (i > 0 && steps.filter(step => step?.action === 'reload').length === 1)) &&
        (s.action === 'text') === (i === steps.length - 1) &&
        typeof s.testId === 'string' &&
        (s.action === 'reload' || controls.includes(s.action)
          ? s.testId === ''
          : /^[a-zA-Z0-9_-]{1,60}$/.test(s.testId)) &&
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
  const profile = parseJourney(JSON.stringify({ steps }), true);
  for (const list of [profile.steps, profile.viewports, profile.mocks]) {
    list.forEach(Object.freeze);
    Object.freeze(list);
  }
  verifiedProfiles.add(Object.freeze(profile));
  return profile;
}

export function checkedProduct(product, requirePair = false, brief = '', retained = []) {
  customerProfile(product?.outcome);
  const paired = requirePair || Object.hasOwn(product, 'alternative');
  if (paired) {
    customerProfile(product.alternative);
    const inputs = task => JSON.stringify(task.steps.slice(0, -1).map(s => [s.action, s.testId, s.value]));
    const expected = task => task.steps.at(-1).value.replace(/\s+/g, ' ');
    if (
      inputs(product.outcome) === inputs(product.alternative) ||
      expected(product.outcome) === expected(product.alternative)
    )
      throw fail('Use two different sets of actions or inputs with distinct visible results.', 409);
  }
  if (
    !keys(product, paired ? ['outcome', 'alternative', 'ideas'] : ['outcome', 'ideas']) ||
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
  const tasks = customerTasks({ product, retainedOutcomes: retained });
  const wording = brief.normalize('NFKC').replace(/[\p{Pd}\s]+/gu, ' ');
  const yesterday = /\b(?:yesterday|previous (?:calendar )?day|day before|prior day)\b/i.test(wording);
  const rolling =
    /\b(?:last|past|previous|rolling|trailing|within|most recent) (?:24|twenty four) (?:h(?:ou)?rs?|hours?)\b/i.test(
      wording
    );
  // A single populated day cannot distinguish a relative count from all history.
  if (
    (yesterday || rolling) &&
    !tasks.some(task => {
      const days = [false];
      for (const step of task.steps) {
        if (step.action === 'nextDay') days.push(false);
        if (['click', 'check', 'uncheck', 'fill', 'select'].includes(step.action)) days[days.length - 1] = true;
      }
      return days.length >= 3 && days.at(-2) && days.slice(0, -2).some(Boolean) && (!rolling || days.at(-1));
    })
  )
    throw fail('The examples need both an older record and a record from yesterday.', 409);
  const has = action => tasks.some(t => t.steps.some(s => s.action === action));
  if (
    /\b(?:tomorrow|following (?:morning|day)|next (?:calendar )?(?:day|morning)|overnight|midnight|day change|date changes?|day rolls? over|daily reset|across days)\b/i.test(
      wording
    ) &&
    !has('nextDay')
  )
    throw fail('The examples must include a change of day. No build started.', 409);
  if (
    /\b(?:stale (?:saves?|edits?|drafts?|copies|versions?)|(?:overlapping|competing|simultaneous|concurrent|conflicting) (?:edit|save|change)\w*|(?:save|edit) conflict\w*|(?:two|both|another|second|multiple|different|separate|other|2) (?:browser |open )?(?:tabs?|windows?|sessions?|copies)|overwrit\w* (?:a |an |the )?(?:newer|other|earlier|first|another|unsaved)|edits? at (?:once|the same time))\b/i.test(
      wording
    ) &&
    !has('secondSession')
  )
    throw fail('The examples must try simultaneous edits. No build started.', 409);
  if (
    needsFractions(wording) &&
    !tasks.some(t => t.steps.some(s => ['fill', 'select'].includes(s.action) && /\d[.,]\d/.test(s.value)))
  )
    throw fail('The examples must check fractional inputs and rounding.', 409);
  if (
    roundingRequired(wording) &&
    !tasks.some(task => {
      const operands = task.steps.filter(s => ['fill', 'select'].includes(s.action)).map(s => s.value);
      const results = task.steps.at(-1).value.match(/\d+(?:[.,]\d+)?/g) ?? [];
      return halfway(operands, results);
    })
  )
    throw fail('The examples must test an exact halfway value and its rounded result.', 409);
  return product;
}

export const outcomeId = outcome => createHash('sha256').update(JSON.stringify(outcome)).digest('hex');

// A legacy one-task receipt keeps its original digest. An ordered suite
// binds every example, including every inherited task.
export const suiteId = tasks => outcomeId(tasks.length === 1 ? tasks[0] : tasks);
export function provedSuite(tasks, checks) {
  const proofs = checks.filter(c => c.kind === 'customer-outcome');
  return proofs.length === tasks.length && tasks.every((task, index) => provedOutcome(task, proofs[index]));
}
export function provedOutcome(outcome, check) {
  const steps = customerProfile(outcome).steps.length;
  return (
    check?.kind === 'customer-outcome' &&
    check.passed === true &&
    check.digest === outcomeId(outcome) &&
    check.screens?.length === 2 &&
    ['desktop', 'mobile'].every(name =>
      check.screens.some(
        s =>
          s.name === name &&
          s.step === steps &&
          (!outcome.steps.some(step => step.action === 'secondSession') || s.conflictHandled === true)
      )
    )
  );
}
// One more correction is useful only if we can show a newly passing
// task and a different, first-time failure on a changed build.
export function customerProgress(row, history, run) {
  const tasks = customerTasks(row);
  if (
    row.status !== 'building' ||
    row.grantId !== null ||
    !(Date.parse(row.expiresAt) > Date.now()) ||
    !run.missionId ||
    !run.postBuild?.buildRunId ||
    !run.report?.tree ||
    tasks.length < 2 ||
    row.ticketIds?.at(-1) !== run.ticketId
  )
    return false;
  const attempts = history.filter(
    r =>
      r.type === 'verification' &&
      r.postBuild &&
      r.revision === run.revision &&
      r.phaseId === run.phaseId &&
      r.missionId === run.missionId &&
      r.ticketId === run.ticketId
  );
  if (attempts.length !== 3 || attempts.at(-1)?.id !== run.id || attempts.some(r => r.status !== 'failed'))
    return false;
  const checks = run.report.checks;
  const last = checks.at(-1);
  const position = checks.filter(c => c.kind === 'customer-outcome').length - 1;
  if (
    position < 1 ||
    position >= tasks.length ||
    last.passed !== false ||
    last.kind !== 'customer-outcome' ||
    last.startupFailed ||
    last.digest !== outcomeId(tasks[position]) ||
    checks.slice(0, -1).some(c => !c.passed) ||
    !provedSuite(tasks.slice(0, position), checks.slice(0, -1))
  )
    return false;
  const prev = attempts.at(-2);
  const failed = prev.report?.checks?.at(-1);
  return (
    !!prev.report?.tree &&
    prev.report.tree !== run.report.tree &&
    prev.postBuild.buildRunId !== run.postBuild.buildRunId &&
    failed?.kind === 'customer-outcome' &&
    !failed.passed &&
    !failed.startupFailed &&
    tasks.slice(0, position).some(t => outcomeId(t) === failed.digest) &&
    !attempts.slice(0, -1).some(r => r.report?.checks?.some(c => c.digest === last.digest))
  );
}

export function outcomeCheck(outcome, result) {
  const steps = customerProfile(outcome).steps.length;
  const screens = ['desktop', 'mobile'].map(name => {
    const v = result.viewports?.filter(v => v.name === name);
    const checks = result.checks?.filter(c => c.viewport === name);
    return {
      name,
      ...(outcome.steps.some(step => step.action === 'secondSession')
        ? { conflictHandled: v?.[0]?.handledConflicts > 0 }
        : {}),
      step:
        v?.length === 1 &&
        v[0].passed &&
        (!outcome.steps.some(step => step.action === 'secondSession') || v[0].handledConflicts > 0) &&
        checks?.length === steps &&
        checks.every(c => c.passed)
          ? v[0].outcomeStep
          : 0
    };
  });
  const missed = screens.find(s => s.step !== steps);
  const passed = result.passed === true && !missed;
  const issue = result.checks?.find(c => c.conflictIssue)?.conflictIssue;
  const guidance =
    issue === 'refresh'
      ? 'Read the same saved item again after the rejected save.'
      : issue === 'warning'
        ? 'Show a new, visible warning explaining the conflicting edit in an alert or live status.'
        : issue === 'draft'
          ? 'Keep every draft field and selection editable and unchanged after the refresh.'
          : outcome.steps.some(s => s.action === 'nextDay')
            ? 'Check entries around local midnight in Dublin in July and across the October clock change. A calendar day can last 25 hours.'
            : outcome.steps.some(s => s.action === 'secondSession')
              ? 'Protect the first save and keep the other draft without automatically retrying.'
              : 'Repair the app to meet the original example.';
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
            '. ' +
            guidance +
            ' Keep the tests intact. Expected exact visible text: ' +
            outcome.steps.at(-1).value
        }
      : {})
  };
}

export const needsFractions = brief =>
  roundingRequired(brief) ||
  /\b(?:decimals?|fractional|part of an hour|parts? of (?:an? )?hours?|partial hours?|fractions? of (?:an? )?hours?|part[ -]time use|(?:half|quarter)[ -](?:hours?|days?)|mortgage calculator|split(?:ting)? bills?)\b/i.test(
    brief
  ) ||
  (/\b(?:estimates?|energy|billing|electricity)\b/i.test(brief) && /\b\d+ minutes?\b/i.test(brief));

export const roundingRequired = brief =>
  /\b(?:rounding|round(?:ed|s)? (?:up|down|half|to|fractional)|halfway|nearest (?:cent|penny|unit)|small amounts|billing rules|(?:cent|penny) (?:out|off))\b/i.test(
    brief
  );

// Check the decimal inputs themselves. A task title containing "half"
// cannot turn a whole-unit example into a rounding boundary.
export function halfway(inputs, results, shift = 0) {
  const decimal = value => String(value).replace(',', '.');
  const places = results
    .filter(value => /^\d+(?:[.,]\d+)?$/.test(String(value)))
    .map(value => decimal(value).split('.')[1]?.length ?? 0);
  const numbers = inputs.map(decimal).filter(value => /^-?\d{1,15}(?:\.\d{1,12})?$/.test(value));
  if (!numbers.length || numbers.length > 12) return false;
  let product = 1n,
    scale = shift;
  for (const number of numbers) {
    const digits = number.split('.')[1]?.length ?? 0;
    product *= BigInt(number.replace('.', '').replace('-', ''));
    scale += digits;
  }
  return places.some(place => {
    if (place >= scale) return false;
    const unit = 10n ** BigInt(scale - place);
    return product % unit === unit / 2n;
  });
}
