import test from 'node:test';
import assert from 'node:assert/strict';
import { checkedProduct } from '../lib/customer-outcome.mjs';
import { managerCard } from '../public/delivery-manager.js';
import { submitObjective } from '../public/objectives.js';
const example = (input, value) => ({
  task: 'Enter ' + input + ' and calculate.',
  steps: [
    { action: 'fill', testId: 'hours', value: input },
    { action: 'click', testId: 'estimate', value: '' },
    { action: 'text', testId: 'result', value }
  ]
});
const product = {
  outcome: example('4', '4 units'),
  alternative: example('8', '8 units'),
  ideas: [{ focus: 'usability', change: 'Add hints.', benefit: 'Make inputs clear.', measure: 'Show examples.' }]
};
test('routine integer inputs cannot prove a rounding, next-day or conflicting edit goal', () => {
  for (const brief of [
    'Correct fractional rounding.',
    'Show changes in the last 24 hours.',
    'Show changes in the past twenty-four hours.',
    'Reset the list the next morning.',
    'Avoid data loss in two browser windows.',
    'Keep both drafts during simultaneous editing.',
    'Never overwrite a newer draft.',
    'Show changes since yesterday.',
    'Prevent stale saves in two tabs.'
  ])
    assert.throws(() => checkedProduct(product, true, brief), /examples/i);
  assert.ok(
    checkedProduct({ ...product, alternative: example('1.125', '1.13 units') }, true, 'Round fractional amounts.')
  );
});

test('a decimal alone cannot demonstrate correct rounding at the halfway point', () => {
  assert.throws(
    () => checkedProduct({ ...product, alternative: example('1.123', '1.12 units') }, true, 'Check rounding.'),
    /halfway/
  );
});
test('the plain language agreement shows exact inputs and results and sends only the selected proposal', async () => {
  const project = { id: 'a', workspace: 'personal', privateApp: true, name: 'Energy' };
  const row = {
    projectId: 'a',
    workspace: 'personal',
    id: 'o',
    brief: 'Estimate usage.',
    product,
    proposal: 'p',
    status: 'awaiting_examples',
    provider: 'codex'
  };
  const state = {
    workspace: 'personal',
    data: {
      objectives: [row],
      projects: [project],
      tickets: [],
      runs: [],
      connections: {},
      providerPolicies: { personal: [] }
    }
  };
  const view = String(managerCard(state, project, 0));
  for (const wording of ['4 units', '8 units', 'Approve examples', 'Only you'])
    assert.ok(view.includes(wording), wording);
  let sent;
  await submitObjective(
    { dataset: { objective: 'a' } },
    { approveExamples: 'o', proposal: 'p', brief: 'ignored' },
    state,
    async (_, body) => {
      sent = body;
    }
  );
  assert.deepEqual(sent, { workspace: 'personal', approveExamples: 'o', proposal: 'p', approve: true });
});

test('two sessions require proof of a handled conflict on each screen', async () => {
  const { outcomeCheck } = await import('../lib/customer-outcome.mjs');
  const target = example('47', 'Draft preserved');
  target.steps.splice(1, 0, ...['secondSession', 'firstSession'].map(action => ({ action, testId: '', value: '' })));
  const viewports = ['desktop', 'mobile'].map(name => ({
    name,
    passed: true,
    outcomeStep: target.steps.length,
    handledConflicts: 0
  }));
  const result = {
    passed: true,
    viewports,
    checks: viewports.flatMap(v => target.steps.map(() => ({ viewport: v.name, passed: true })))
  };
  assert.equal(outcomeCheck(target, result).passed, false);
  viewports[0].handledConflicts = 1;
  assert.equal(outcomeCheck(target, result).passed, false);
  viewports[1].handledConflicts = 1;
  assert.equal(outcomeCheck(target, result).passed, true);
});

test('relative history needs an older record outside the window as well as a recent record', () => {
  const advance = { action: 'nextDay', testId: '', value: '' };
  const record = { action: 'click', testId: 'add', value: '' };
  const report = { action: 'click', testId: 'show', value: '' };
  const history = steps => ({
    ...product,
    outcome: {
      task: 'Count records since yesterday.',
      steps: [...steps, report, { action: 'text', testId: 'result', value: 'One change' }]
    }
  });
  assert.throws(() => checkedProduct(history([record, advance]), true, 'Show changes since yesterday.'), /older/);
  assert.throws(
    () => checkedProduct(history([record, advance, advance]), true, 'Show changes since yesterday.'),
    /older/
  );
  assert.ok(checkedProduct(history([record, advance, record, advance]), true, 'Show changes since yesterday.'));
});
