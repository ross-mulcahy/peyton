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
const alternative = {
  task: 'Check a smaller drive.',
  steps: [{ ...outcome.steps[0], value: '8' }, outcome.steps[1], { ...outcome.steps[2], value: '2 days' }]
};
const product = { outcome, alternative, ideas };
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

test('each planned example has separate proof, changed inputs and a distinct answer', async () => {
  const { suiteId, provedSuite, customerTasks } = await import('../lib/customer-outcome.mjs');
  assert.throws(() =>
    validateResult(
      {
        summary: 'Plan',
        tickets: [{ title: 'T', requirements: 'Calculate', acceptance: 'Correct', phases: ['Build'] }],
        product: { outcome, ideas }
      },
      'scope',
      null,
      true
    )
  );
  assert.deepEqual(checkedProduct({ outcome, ideas }), { outcome, ideas });
  for (const steps of [
    [...outcome.steps.slice(0, 2), alternative.steps.at(-1)],
    [...alternative.steps.slice(0, 2), { ...outcome.steps.at(-1), value: '12  days' }]
  ]) {
    assert.throws(() => checkedProduct({ ...product, alternative: { ...alternative, steps } }));
  }
  const tasks = customerTasks({ product });
  const proofs = tasks.map(t => outcomeCheck(t, result));
  assert.equal(provedSuite(tasks, proofs), true);
  assert.equal(provedSuite(tasks, [proofs[0]]), false);
  assert.equal(provedSuite(tasks, [proofs[0], proofs[0]]), false);
  assert.equal(provedSuite(tasks, proofs.toReversed()), false);
  assert.equal(suiteId([outcome]), outcomeId(outcome));
  const tracking = { outcome, additional: [alternative], release: 'active', outcomeDigest: suiteId(tasks) };
  let calls = 0;
  const replay = () =>
    replayCustomer({ hash: 'active', files: new Map() }, tracking, signal, async () =>
      ++calls === 1
        ? result
        : {
            ...result,
            passed: false,
            checks: result.checks.map((c, i) => (i === 5 ? { ...c, passed: false, missedStep: 3 } : c))
          }
    );
  assert.equal(await replay(), 'customer:mobile:3:2');
  tracking.additional = [];
  await assert.rejects(replay, /changed/);
  assert.equal(calls, 2);
});

test('a saved result must survive a real browser reload on both screens', { timeout: 45000 }, async t => {
  if (process.env.PEYTON_REQUIRE_CHROME !== '1' && !(await browserSetup()).available)
    return t.skip('Chrome is unavailable.');
  const reload = { action: 'reload', value: '', testId: '' };
  const task = { ...outcome, steps: [...outcome.steps.slice(0, 2), reload, outcome.steps.at(-1)] };
  assert.throws(() => customerProfile({ ...task, steps: [reload, ...outcome.steps] }));
  assert.throws(() => customerProfile({ ...task, steps: [outcome.steps[0], reload, reload, outcome.steps[2]] }));
  const replay = async save => {
    const html =
      '<input data-testid="gb"><button data-testid="estimate">Save</button><output data-testid="result"></output><script>const out=document.querySelector("output");out.textContent=localStorage.days||"";document.querySelector("button").onclick=()=>{out.textContent="12 days";' +
      (save ? 'localStorage.days=out.textContent' : '') +
      '}</script>';
    return replayCustomer(
      { hash: 'r', files: new Map([['/index.html', ['text/html', Buffer.from(html).toString('base64')]]]) },
      { release: 'r', outcome: task, outcomeDigest: outcomeId(task) },
      signal
    );
  };
  assert.equal(await replay(true), null);
  assert.equal(await replay(false), 'customer:desktop:4');
});

test('automatic improvements require a current matching healthy private app and bounded permission', async () => {
  const { nextImprovement } = await import('../lib/server/objectives.mjs');
  const { suiteId } = await import('../lib/customer-outcome.mjs');
  const project = { id: 'p', workspace: 'personal', privateApp: true };
  const row = {
    projectId: 'p',
    workspace: 'personal',
    id: 'r',
    grantId: null,
    status: 'delivered',
    provider: 'codex',
    release: 'live',
    product,
    ownership: { remaining: 2 },
    expiresAt: new Date(10000).toISOString()
  };
  const watch = {
    objective: 'r',
    digest: suiteId([outcome, alternative]),
    streak: 3,
    release: 'live',
    lastPass: new Date(9000).toISOString()
  };
  const site = {
    projectId: 'p',
    workspace: 'personal',
    objectiveId: 'r',
    status: 'healthy',
    active: 'live',
    nextCheckAt: new Date(11000).toISOString(),
    outcomeWatch: watch
  };
  const next = (patch = {}, change = {}, when = 9500) =>
    nextImprovement(project, [{ ...row, ...patch }], { ...site, ...change }, when);
  assert.equal(next(), 1);
  assert.equal(next({ dismissedIdeas: [{ index: 1 }] }), 0);
  assert.equal(next({ dismissedIdeas: [{ index: 1 }, { index: 0 }] }), undefined);
  assert.equal(next({}, {}, 10000), undefined);
  const day = 86400000;
  const iso = n => new Date(n * day).toISOString();
  const continuous = { ...row, verifiedAt: iso(1), ownership: { weeklySince: iso(2) } };
  const replay = (n, change = {}, lastPass = n) =>
    next(
      { ...continuous, ...change },
      { nextCheckAt: iso(n + 1), outcomeWatch: { ...watch, lastPass: iso(lastPass) } },
      n * day
    );
  assert.equal(replay(8), undefined);
  assert.equal(replay(9, {}, 8.9999), undefined);
  assert.equal(replay(9), 1);
  const review = { ownership: { weeklySince: iso(2), renew: true }, dismissedIdeas: [{ index: 1 }, { index: 0 }] };
  assert.equal(replay(9, review), null);
  assert.equal(replay(9, { ...review, grantId: 'paid' }), undefined);
  assert.equal(replay(8, review), undefined);
  assert.equal(replay(9, review, 8.9), undefined);
  assert.equal(replay(9, { ...review, ownership: { ...review.ownership, stoppedAt: iso(3) } }), undefined);
  assert.equal(replay(80), 1);
  assert.equal(replay(80, { verifiedAt: iso(74) }), undefined);
  assert.equal(replay(80, { ownership: { weeklySince: iso(1), stoppedAt: iso(70) } }), undefined);
  assert.equal(replay(80, { ownership: { weeklySince: 'invalid' } }), undefined);
  assert.equal(replay(80, { ownership: { weeklySince: iso(2), remaining: 1 } }), undefined);
  assert.equal(replay(80, { grantId: 'paid' }), undefined);
  assert.equal(replay(80, { verifiedAt: null }), undefined);
  assert.equal(replay(80, { provider: 'anthropic' }), undefined);
  assert.equal(replay(80, { dismissedIdeas: [{ index: 1 }, { index: 0 }] }), undefined);
  assert.equal(nextImprovement(project, [row, { status: 'queued' }], site, 9500), undefined);
  for (const patch of [
    { ownership: null },
    { ownership: { remaining: 0 } },
    { ownership: { remaining: 3 } },
    { ownership: { remaining: 1, stoppedAt: 'now' } },
    { provider: 'anthropic' },
    { grantId: 'paid' },
    { repairId: 'r2' },
    { workspace: 'work' },
    { status: 'withdrawn' }
  ])
    assert.equal(next(patch), undefined);
  for (const change of [
    { status: 'suspect' },
    { stopped: true },
    { rolledBack: true },
    { active: 'other' },
    { nextCheckAt: new Date(1).toISOString() },
    { workspace: 'work' },
    { outcomeWatch: { ...watch, streak: 2 } },
    { outcomeWatch: { ...watch, digest: 'wrong' } }
  ])
    assert.equal(next({}, change), undefined);
});

test('one additional repair needs measured improvement on the same mission with new evidence', async () => {
  const { customerProgress } = await import('../lib/customer-outcome.mjs');
  const row = {
    ticketIds: ['t'],
    status: 'building',
    grantId: null,
    expiresAt: new Date(Date.now() + 360000).toISOString(),
    product
  };
  const primary = outcomeCheck(outcome, result),
    failed = { ...primary, passed: false };
  const attempts = [1, 2, 3].map(id => ({
    id,
    ticketId: 't',
    missionId: 'm',
    phaseId: 'phase',
    type: 'verification',
    revision: 2,
    status: 'failed',
    postBuild: { buildRunId: id + '-worker' },
    report: {
      tree: id + '-files',
      checks: id === 3 ? [primary, { ...failed, digest: outcomeId(alternative) }] : [failed]
    }
  }));
  const last = attempts.at(-1);
  assert.ok(customerProgress(row, attempts, last));
  for (const patch of [
    { grantId: 'paid' },
    { status: 'held' },
    { expiresAt: 'invalid' },
    { ticketIds: ['t', 'another'] }
  ])
    assert.equal(customerProgress({ ...row, ...patch }, attempts, last), false);
  for (const patch of [
    { missionId: 'another' },
    { revision: 1 },
    { report: { ...attempts[1].report, tree: last.report.tree } },
    { report: last.report },
    { status: 'cancelled' }
  ])
    assert.equal(customerProgress(row, [attempts[0], { ...attempts[1], ...patch }, last], last), false);
  assert.equal(customerProgress(row, [...attempts, last], last), false);
  const startup = structuredClone(last);
  startup.report.checks[1].startupFailed = true;
  assert.equal(customerProgress(row, [...attempts.slice(0, 2), startup], startup), false);
});

test('review receives a minimal test receipt only for a matching command on the independently verified copy', async () => {
  const { privateTestReport } = await import('../lib/verification-routing.mjs');
  const path = '/private/test/source';
  const argv = ['/opt/node/bin/node', '--test'];
  const project = {
    id: 'project',
    workspace: 'personal',
    privateApp: true,
    autonomy: 'L3',
    testProfile: { commands: [{ argv }] }
  };
  const ticket = {
    id: 'issue',
    projectId: project.id,
    workspace: project.workspace,
    provider: 'codex',
    objectiveId: 'goal',
    workCopy: { status: 'active', path },
    revision: 1
  };
  const record = { ticketId: ticket.id, revision: 1, status: 'succeeded', projectId: project.id, phaseId: 'build' };
  const check = {
    ...record,
    type: 'verification',
    postBuild: { buildRunId: 'b' },
    report: { tree: 'tree', passed: true, checks: [{ kind: 'test', passed: true }] }
  };
  const entry = { command: argv.join(' '), exitCode: 0 };
  const build = {
    ...record,
    id: 'b',
    provider: ticket.provider,
    type: 'execute',
    claimCheck: { passed: true },
    context: { ticket, project: { ...project, path } },
    adoptedChange: { after: 'tree' },
    activityLedger: { commands: [{ ...entry, command: "/bin/zsh -lc '" + entry.command + "'" }] },
    result: { outcome: 'completed', summary: 'untrusted', evidence: { commandsRun: [entry] } }
  };
  const get = (patch = {}, extra = {}) =>
    privateTestReport(project, ticket, { ...check, ...extra }, { ...build, ...patch });
  const report = get();
  assert.equal(report.workerTestReport.command, 'node --test');
  assert.doesNotMatch(JSON.stringify(report), /untrusted|private|opt/);
  const observed = {
    ...check.report,
    checks: [{ kind: 'test', passed: true, tests: { status: 'observed', count: 21 } }]
  };
  const counts = (summary, report = observed) =>
    get({ result: { ...build.result, summary } }, { report }).workerTestReport.reportedCounts;
  for (const text of [
    'All 21 automated tests passed with zero failures.',
    'The full Node test run passed 21 tests with 0 failures, 0 skipped and 0 cancelled.',
    'My rerun passed all 21 tests, with 0 failures and 0 skipped.',
    '21 passed, 0 failed.'
  ]) {
    assert.deepEqual(counts(text), { passed: 21, failed: 0 });
    assert.equal(counts(text, check.report), undefined);
  }
  for (const text of [
    '21 passed',
    '20 passed, 0 failed',
    'Expected 21 passed, 0 failed',
    '21 passed, 1 failed',
    '21 passed, 0 failed. 25 passed, 0 failed.'
  ])
    assert.equal(counts(text), undefined);
  for (const patch of [
    { id: 'other' },
    { revision: 2 },
    { phaseId: 'other' },
    { provider: 'other' },
    { claimCheck: { passed: false } },
    { context: {} },
    { adoptedChange: { after: 'other' } },
    { activityLedger: { ...build.activityLedger, truncated: true } },
    { result: { ...build.result, evidence: { commandsRun: [] } } }
  ])
    assert.equal(get(patch), undefined);
  for (const item of [
    { ...entry, exitCode: 1 },
    { ...entry, command: 'echo ' + entry.command },
    { ...entry, command: entry.command + ' || true' }
  ])
    assert.equal(get({ activityLedger: { commands: [item] } }), undefined);
  for (const extra of [
    { ticketId: 'other' },
    { report: { ...check.report, passed: false } },
    { postBuild: null },
    { deletedAt: 'now' }
  ])
    assert.equal(get({}, extra), undefined);
});
