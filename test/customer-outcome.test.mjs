import test from 'node:test';
import assert from 'node:assert/strict';
import {
  priorProduct,
  checkedProduct,
  customerProfile,
  outcomeCheck,
  provedOutcome,
  outcomeId
} from '../lib/customer-outcome.mjs';
import { resilientBrowser } from '../lib/browser-recovery.mjs';
import { replayCustomer, outcomeWatch } from '../lib/server/site-monitor.mjs';
import { browserSetup } from '../lib/verification.mjs';
import { codexResultSchema, validateResult } from '../lib/workers.mjs';
import { roadmap } from '../public/delivery-manager.js';
import { submitObjective } from '../public/objectives.js';

const outcome = {
  task: 'Check how many days the storage will last.',
  steps: [
    { action: 'fill', testId: 'gb', value: '51' },
    { action: 'click', testId: 'estimate', value: '' },
    { action: 'text', testId: 'result', value: '12 days' }
  ]
};
const ideas = [
  {
    change: 'Keep the last estimate.',
    benefit: 'Preserve progress',
    measure: 'Reload and check the estimate.',
    focus: 'reliability'
  },
  {
    change: 'Show a warning before space runs out.',
    benefit: 'Plan ahead',
    measure: 'Show a warning under seven days.',
    focus: 'usability'
  }
];
const product = { outcome, ideas };
const names = ['desktop', 'mobile'];
const result = {
  passed: true,
  viewports: names.map(name => ({ name, passed: true, outcomeStep: 3 })),
  checks: names.flatMap(viewport => outcome.steps.map(() => ({ viewport, passed: true })))
};
const signal = new AbortController().signal;
test('private planning locks an independent scenario before coding, with no arbitrary browser actions or echoed input', () => {
  const plan = {
    summary: 'Ready',
    tickets: [{ title: 'Storage', requirements: 'Calculate', acceptance: 'Correct', phases: ['Build'] }]
  };
  assert.ok(codexResultSchema({ type: 'scope', automaticPlan: { productPlan: true } }).required.includes('product'));
  assert.ok(!codexResultSchema({ type: 'scope' }).required.includes('product'));
  assert.throws(() => validateResult(plan, 'scope', null, true));
  assert.equal(validateResult({ ...plan, product }, 'scope', null, true).product, product);
  assert.throws(() => checkedProduct({ outcome, ideas: [ideas[0], ideas[0]] }));
  const [fill, click, text] = outcome.steps;
  for (const steps of [
    [text],
    [click, { ...text, selector: 'input' }],
    [fill, { ...text, testId: 'gb' }],
    [fill, click, { ...text, value: '51' }],
    [{ ...click, action: 'navigate' }, text],
    [...Array(10).fill(click), text]
  ])
    assert.throws(() => customerProfile({ ...outcome, steps }));
  const check = outcomeCheck(outcome, result);
  assert.equal(provedOutcome(outcome, check), true);
  assert.equal(provedOutcome({ ...outcome, task: 'Different' }, check), false);
  for (const partial of [
    { checks: [] },
    { viewports: [result.viewports[0], result.viewports[0]] },
    { passed: false }
  ]) {
    assert.equal(provedOutcome(outcome, outcomeCheck(outcome, { ...result, ...partial })), false);
  }
});

test('restart a disposable browser twice, without retrying product failures or cancellation', async () => {
  const events = [],
    times = [];
  const options = { signal, onEvent: e => events.push(e) };
  const wait = async ms => times.push(ms);
  let calls = 0;
  const success = await resilientBrowser(
    async () => {
      if (++calls === 1) throw Object.assign(Error('resource'), { code: 'EAGAIN' });
      return calls === 2 ? { startupFailed: true, passed: false } : result;
    },
    {},
    options,
    wait
  );
  assert.deepEqual(times, [1000, 4000]);
  assert.equal(success.recovery.length, 2);
  assert.equal(events.length, 2);
  const fail = { passed: false, checks: [{ passed: false }] };
  assert.equal(await resilientBrowser(async () => fail, {}, options, wait), fail);
  const blocked = await resilientBrowser(async () => ({ startupFailed: true, passed: false }), {}, options, wait);
  assert.equal(blocked.passed, false);
  assert.equal(blocked.recovery.length, 2);
  await assert.rejects(
    resilientBrowser(() => assert.fail(), {}, { ...options, signal: AbortSignal.abort() }, wait),
    { name: 'AbortError' }
  );
});

test('live monitoring rejects a changed receipt, wrong release or inconclusive evidence', async () => {
  const release = { hash: 'r', files: new Map() };
  const tracking = { release: 'r', outcome, outcomeDigest: outcomeId(outcome) };
  const check = (patch, run) => replayCustomer(release, { ...tracking, ...patch }, signal, run);
  await assert.rejects(
    check({ release: 'other' }, () => assert.fail()),
    /changed/
  );
  await assert.rejects(
    check({ outcomeDigest: 'wrong' }, () => assert.fail()),
    /changed/
  );
  await assert.rejects(
    check({}, async () => ({ passed: false, checks: [], viewports: [] })),
    /could not/
  );
  assert.equal(await check({}, async () => result), null);
});

test('a wrong but similar answer cannot pass the exact pre-build customer scenario', { timeout: 45000 }, async t => {
  if (process.env.PEYTON_REQUIRE_CHROME !== '1' && !(await browserSetup()).available)
    return t.skip('Chrome is unavailable.');
  const replay = answer => {
    const html =
      '<input data-testid="gb"><button data-testid="estimate" onclick="document.querySelector(\'output\').textContent=\'' +
      answer +
      '\'">Estimate</button><output data-testid="result"></output>';
    return replayCustomer(
      { hash: 'r', files: new Map([['/index.html', ['text/html', Buffer.from(html).toString('base64')]]]) },
      { release: 'r', outcome, outcomeDigest: outcomeId(outcome) },
      signal
    );
  };
  assert.equal(await replay('12 days'), null);
  assert.equal(await replay('112 days'), 'customer:desktop:3');
});

test('rank roadmap items again after incidents, retain dismissed choices and submit only the selected idea', async () => {
  const row = { id: 'a', product };
  assert.equal(roadmap(row, [row], null)[0].index, 1);
  assert.equal(roadmap(row, [row], { healthHistory: [{ status: 'rolled_back' }] })[0].index, 0);
  assert.deepEqual(
    roadmap(
      row,
      [
        { ...row, dismissedIdeas: [{ index: 1 }] },
        { feedbackFor: 'a', ideaIndex: 0 }
      ],
      null
    ),
    []
  );
  const calls = [];
  const post = values =>
    submitObjective(
      { dataset: { objective: 'id' } },
      { deliveryId: 'a', deliveryAt: 'stamp', ideaIndex: '0', ...values },
      { workspace: 'personal' },
      (route, body) => calls.push(body)
    );
  await post({ dismissIdea: 'yes' });
  assert.deepEqual(calls[0], {
    workspace: 'personal',
    deliveryId: 'a',
    deliveryAt: 'stamp',
    ideaIndex: 0,
    dismissIdea: true
  });
  await post({ feedback: 'yes', deploy: 'on' });
  assert.equal(calls[1].ideaIndex, 0);
  assert.ok(calls[1].feedback && calls[1].deploy);
});

test('monitoring binds the roadmap to one release and spaced healthy checks, excluding outages', () => {
  const latest = { id: 'one', release: 'r', outcomeDigest: outcomeId(outcome) };
  const row = { ...latest, product };
  const site = { outcomeWatch: null, healthHistory: [] };
  const observe = (status, seconds, reason = '') =>
    (site.outcomeWatch = outcomeWatch(site, latest, {
      status,
      active: 'r',
      at: new Date(seconds * 1000).toISOString(),
      reason
    }));
  observe('suspect', 0, 'customer:mobile:3');
  assert.equal(roadmap(row, [row], site)[0].focus, 'reliability');
  observe('unavailable', 10);
  assert.equal(site.outcomeWatch.missed, 1);
  observe('healthy', 15);
  observe('healthy', 24);
  observe('healthy', 76);
  assert.equal(site.outcomeWatch.passed, 2);
  assert.equal(roadmap(row, [row], site)[0].focus, 'reliability');
  observe('healthy', 140);
  assert.equal(roadmap(row, [row], site)[0].focus, 'usability');
  latest.release = 's';
  observe('healthy', 220);
  assert.equal(site.outcomeWatch.passed, 0);
  assert.equal(site.outcomeWatch.missed, 0);
});

test('the planner inherits only prior product evidence in the same project, Space and provider', () => {
  const row = { projectId: 'p', workspace: 'personal', provider: 'a', feedbackFor: 'prior' };
  const previous = {
    ...row,
    id: 'prior',
    verifiedAt: 'then',
    acceptedAt: 'later',
    product,
    dismissedIdeas: [{ index: 1 }],
    privateNote: 'do not send'
  };
  assert.deepEqual(priorProduct([previous], row), { outcome, accepted: true, dismissed: [ideas[1].change] });
  for (const patch of [
    { workspace: 'work' },
    { projectId: 'other' },
    { provider: 'b' },
    { verifiedAt: null },
    { id: 'other' }
  ])
    assert.equal(priorProduct([{ ...previous, ...patch }], row), null);
});
