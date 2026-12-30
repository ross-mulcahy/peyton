import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../server.mjs';
import { customerTasks, outcomeId, suiteId } from '../lib/customer-outcome.mjs';
import { replayCustomer } from '../lib/server/site-monitor.mjs';
import { browserSetup } from '../lib/verification.mjs';
import { temporaryWorkspace } from './temporary-workspace.mjs';
import { inheritExamples, ticketExamples } from '../lib/server/example-contract.mjs';
import { managerCard } from '../public/delivery-manager.js';
import { displayComparison } from '../public/approve-examples.js';
import { submitObjective } from '../public/objectives.js';
import { projectHistory } from '../public/project-history.js';
import { reviewedChain } from '../lib/server/delivery-evidence.mjs';

const click = testId => ({ action: 'click', testId, value: '' });
const fill = value => ({ action: 'fill', testId: 'draft', value });
const example = (task, steps, value) => ({ task, steps: [...steps, { action: 'text', testId: 'message', value }] });
const saved = example('Save a maintenance note.', [fill('Service the pump'), click('save')], 'Saved 3 words.');
const warning = example(
  'Explain why an empty note cannot be saved.',
  [click('save')],
  'Enter a maintenance note before saving.'
);
const count = example('Count a longer draft.', [fill('Inspect the spare drive'), click('count')], '4 words in draft.');
const empty = example('Count an empty draft.', [click('count')], 'Nothing to count.');
const undo = example(
  'Restore the saved note.',
  [fill('Check fans'), click('save'), fill('Replace fans'), click('undo')],
  'Restored Check fans.'
);
const clear = example('Undo before the first save.', [fill('Clean fans'), click('undo')], 'Draft cleared.');
const cases = [saved, warning, count, empty, undo, clear];
const products = [
  [saved, warning],
  [count, empty],
  [undo, clear],
  [undo, clear]
].map(([outcome, alternative]) => ({
  outcome,
  alternative,
  ideas: [
    {
      change: 'Count draft words.',
      benefit: 'Check draft length.',
      measure: 'Report the draft word count.',
      focus: 'usability'
    }
  ]
}));

test('pre-upgrade receipts keep their order and the next release recovers missing ancestors without crossing boundaries', () => {
  const common = { projectId: 'id', workspace: 'personal', provider: 'codex', status: 'delivered' };
  const initial = { ...common, id: 'start', product: products[0] };
  const weekly = {
    ...common,
    id: 'weekly',
    feedbackFor: initial.id,
    ownership: { parent: initial.id },
    product: products[1],
    protectedOutcome: saved
  };
  const feedback = { ...common, id: 'end', feedbackFor: weekly.id, product: products[2] };
  const history = [initial, weekly, feedback];
  const one = { ...initial, product: { outcome: saved, ideas: initial.product.ideas } };
  assert.equal(suiteId(customerTasks(one)), outcomeId(saved));
  assert.deepEqual(inheritExamples([one], one).retainedOutcomes, [saved]);
  assert.deepEqual(customerTasks(weekly), [count, empty, saved]);
  assert.deepEqual(customerTasks(feedback), [undo, clear]);
  const next = inheritExamples(history, feedback);
  assert.deepEqual(next.retainedOutcomes, [undo, clear, count, empty, saved, warning]);
  for (const patch of [
    { workspace: 'work' },
    { projectId: 'other' },
    { provider: 'other' },
    { feedbackFor: feedback.id },
    { status: 'cancelled' }
  ])
    assert.throws(() => inheritExamples([initial, { ...weekly, ...patch }, feedback], feedback));
  const retire = inheritExamples(history, feedback, { action: 'retire', approved: true, original: warning });
  const update = { ...common, ...retire, id: 'next', feedbackFor: feedback.id, product: products[3] };
  assert.deepEqual(inheritExamples([...history, update], update).retainedOutcomes, [undo, clear, count, empty, saved]);
  assert.deepEqual(customerTasks(feedback), [undo, clear]);
});

test('long suites reach a reviewer even with a full ticket and stay out of editable ticket text', () => {
  const retainedOutcomes = Array.from({ length: 110 }, (_, i) => ({ ...saved, task: 'Retained example ' + i }));
  const ticket = {
    projectId: 'id',
    workspace: 'work',
    objectiveId: 'goal',
    objectiveJourney: 'generate',
    id: 'final',
    requirements: 'a'.repeat(20000)
  };
  const row = { ...ticket, product: products[2], retainedOutcomes, ticketIds: ['final'] };
  const supplied = ticketExamples({ get: () => row }, ticket);
  assert.equal(ticket.requirements.length, 20000);
  assert.equal(supplied.customerSuite, suiteId(customerTasks(row)));
  for (const task of retainedOutcomes) assert.ok(supplied.ticket.requirements.includes(JSON.stringify(task)));
});

test('example edits require explicit feedback consent and are visible in project decisions', async () => {
  const project = { id: 'app', name: 'Notebook', workspace: 'personal', privateApp: true, updatedAt: 'now' };
  const goal = {
    projectId: 'app',
    workspace: 'personal',
    provider: 'codex',
    id: 'current',
    status: 'delivered',
    brief: 'Undo changes',
    updatedAt: 'v3',
    createdAt: '2026-01-03T00:00:00Z',
    product: products[2],
    retainedOutcomes: cases.slice(0, 4),
    ticketIds: ['one'],
    proof: [{ ticketId: 'one', revision: 1, tree: 'tree' }]
  };
  const ticket = {
    id: 'one',
    workspace: 'personal',
    projectId: 'app',
    objectiveId: 'current',
    title: 'Undo',
    revision: 1,
    status: 'review',
    verified: { revision: 1, tree: 'tree' }
  };
  const data = {
    projects: [project],
    objectives: [goal],
    tickets: [ticket],
    runs: [],
    reviewSettings: { enabled: true, provider: 'codex' },
    connections: { codex: { available: true } },
    providerPolicies: { personal: ['codex'] }
  };
  const state = { data, workspace: 'personal' };
  const view = String(managerCard(state, project, 0));
  assert.match(view, /I approve/);
  for (const c of cases) assert.ok(view.includes(c.task));
  const form = { dataset: { objective: 'app' } };
  const input = {
    deliveryId: 'current',
    deliveryAt: 'v3',
    feedback: 'yes',
    brief: 'Change the warning',
    exampleOriginal: JSON.stringify(warning),
    exampleAction: 'replace',
    exampleExpected: 'Please add a note.'
  };
  let sent;
  const api = async (path, payload) => {
    sent = payload;
  };
  await assert.rejects(submitObjective(form, input, state, api));
  assert.equal(sent, undefined);
  await submitObjective(form, { ...input, approveExampleChange: 'yes' }, state, api);
  assert.deepEqual(sent.exampleChange, {
    action: 'replace',
    original: warning,
    approved: true,
    expected: 'Please add a note.'
  });
  const update = inheritExamples([goal], goal, sent.exampleChange);
  data.objectives.push({ ...goal, ...update, id: 'change', feedbackFor: goal.id });
  const log = JSON.stringify(projectHistory(data, 'personal', project.id));
  assert.match(log, /Customer approved/);
  assert.ok(log.includes('Please add a note.'));
  assert.ok(log.includes(warning.steps.at(-1).value));
});

test('monitoring checks every retained example and reports the failing position beyond three', async () => {
  const tasks = Array.from({ length: 12 }, (_, i) => example('Example ' + i, [click('save')], 'Result ' + i));
  const tracking = { release: 'app', outcome: tasks[0], additional: tasks.slice(1), outcomeDigest: suiteId(tasks) };
  let calls = 0;
  const run = async () => {
    const passed = ++calls !== 12;
    const viewports = ['desktop', 'mobile'].map(name => ({ name, passed, outcomeStep: 2 }));
    return {
      passed,
      viewports,
      checks: viewports.flatMap(({ name: viewport }) => [
        { viewport, passed: true },
        { viewport, passed, missedStep: passed ? undefined : 2 }
      ])
    };
  };
  assert.equal(
    await replayCustomer({ hash: 'app', files: new Map() }, tracking, new AbortController().signal, run),
    'customer:desktop:2:12'
  );
  assert.equal(calls, 12);
});

test(
  'Rackbook repeats every original example through weekly work and feedback and blocks a lost warning',
  // Four deliveries include independent browser runs for every retained
  // example and repeated checks of the active site. Bound the whole trial
  // separately from the watchdog for a stalled run on slower Macs.
  { timeout: 900000 },
  async t => {
    if (process.env.PEYTON_REQUIRE_CHROME !== '1' && !(await browserSetup()).available)
      return t.skip('Chrome is unavailable.');
    const { dir, cleanup } = await temporaryWorkspace(t, 'peyton-keep-examples-');
    const workspace = 'personal',
      provider = 'codex',
      reviews = [];
    let cycle = -1;
    const worker = async ({ run, directory, onEvent, prompt }) => {
      const criteria = [{ id: 'AC1', status: 'met', evidence: 'The reminder controls are implemented in web/app.js.' }];
      if (run.type === 'scope') {
        cycle++;
        return {
          summary: 'Maintenance reminders',
          product: products[cycle],
          tickets: [
            {
              title: 'Update reminders',
              requirements: 'Implement this change for reminders.',
              acceptance: 'The requested controls work.',
              phases: ['Build']
            }
          ]
        };
      }
      if (run.type === 'review') {
        reviews.push(prompt);
        return { summary: 'Controls are working.', criteria, verdict: 'approve', findings: [] };
      }
      assert.equal(run.type, 'execute');
      const files = {};
      if (cycle === 0) {
        await mkdir(join(directory, 'web'), { recursive: true });
        files['web/index.html'] =
          '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><input data-testid="draft"><button data-testid="save">Save</button><button data-testid="count">Count</button><button data-testid="undo">Undo</button><output data-testid="message"></output><script src="./app.js"></script>';
        files['peyton.browser.json'] = JSON.stringify({ steps: saved.steps });
        files['word-count.test.mjs'] =
          "import test from 'node:test';import assert from 'node:assert/strict';test('count words',()=>assert.equal('Inspect the pump'.split(' ').length,3));";
      }
      files['web/app.js'] = [
        "const input=document.querySelector('input'),out=document.querySelector('output'); let last='';",
        'const words=()=>input.value.trim().split(/\\s+/).length;',
        "document.querySelector('[data-testid=save]').onclick=()=>{ if(input.value.trim()){last=input.value;out.textContent='Saved '+words()+' words.';}else out.textContent=" +
          JSON.stringify(cycle === 3 ? '' : warning.steps.at(-1).value) +
          ';};',
        cycle >= 1
          ? "document.querySelector('[data-testid=count]').onclick=()=>out.textContent=input.value?words()+' words in draft.':'Nothing to count.';"
          : '',
        cycle >= 2
          ? "document.querySelector('[data-testid=undo]').onclick=()=>{input.value=last;out.textContent=last?'Restored '+last+'.':'Draft cleared.';};"
          : '',
        cycle === 3 ? "document.querySelector('button').style.padding='12px';" : ''
      ].join('\n');
      for (const [name, body] of Object.entries(files)) await writeFile(join(directory, name), body);
      const filesChanged = Object.keys(files);
      onEvent({
        type: 'file_change',
        text: 'Edited reminders',
        changes: filesChanged.map(path => ({ path })),
        status: 'completed'
      });
      return {
        outcome: 'completed',
        questions: [],
        summary: 'Implemented reminders.',
        deliverables: [],
        permissionRequest: null,
        blocker: null,
        evidence: { criteria, commandsRun: [], filesChanged }
      };
    };
    const app = createApp({
      dataDir: join(dir, 'personal'),
      goalRoot: join(dir, 'builds'),
      connectionOptions: { env: {} },
      checkCodex: async () => ({ available: true }),
      getModels: async () => [],
      workers: { codex: worker }
    });
    cleanup.defer(() => app.close());
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + app.server.address().port + '/api/';
    const csrf = (await (await fetch(base + 'state')).json()).csrf;
    async function post(url, input, status = 200) {
      const res = await fetch(base + url, {
        method: 'POST',
        headers: { 'X-Peyton-Token': csrf, 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspace, ...input })
      });
      const data = await res.json();
      assert.equal(res.status, status, JSON.stringify(data).slice(0, 200));
      return data;
    }
    await post('review/settings', { provider, enabled: true, deepseekMaxUsdPerTicket: 0, chatMaxUsdPerProjectDay: 0 });
    const project = await post('private-apps', {
      provider,
      approve: true,
      requestId: crypto.randomUUID(),
      weekly: true,
      autoRepair: true,
      name: 'Rackbook',
      brief: 'Write maintenance reminders.'
    });
    const url = 'projects/' + project.id + '/objectives',
      store = app.store;
    const goals = () => store.all('local_settings').filter(s => s.id.startsWith('project-objective:'));
    const site = () => store.get('local_settings', 'project-site:' + project.id);
    const feedback = (row, brief) => ({
      deliveryId: row.id,
      deliveryAt: row.updatedAt,
      approve: true,
      feedback: true,
      deploy: true,
      provider,
      updatedAt: project.updatedAt,
      brief
    });
    const wait = async index => {
      let progress,
        stalledAt = Date.now();
      while (Date.now() - stalledAt < 100000) {
        const row = goals()[index];
        const latest = store.all('runs').at(-1);
        const deployment = store
          .where('local_settings', 'projectId', project.id)
          .find(s => s.id === 'project-site:' + project.id);
        const milestone = JSON.stringify([
          row?.status,
          latest?.id,
          latest?.status,
          latest?.events?.length,
          deployment?.active,
          deployment?.checkedAt
        ]);
        if (progress !== milestone) {
          progress = milestone;
          stalledAt = Date.now();
        }
        if (row?.status === 'awaiting_examples') {
          assert.notEqual(index, 1, 'standing weekly work must remain autonomous');
          assert.ok(!row.ticketIds);
          await post(url, { approveExamples: row.id, proposal: row.proposal, approve: true });
        }
        if (row && (['held', 'delivered'].includes(row.status) || store.all('queue').some(j => j.status === 'paused')))
          return row;
        await delay(100);
      }
      assert.fail('No progress for 100 seconds on release ' + index + ' ' + summary(goals()[index]));
    };
    const summary = row =>
      JSON.stringify([
        row.status,
        row.reason,
        store
          .all('runs')
          .slice(-4)
          .map(r => [r.type, r.error, r.report?.checks?.at(-1)?.error]),
        store.all('queue').map(j => j.reason)
      ]).slice(0, 850);
    const passed = async index => {
      const row = await wait(index);
      assert.equal(row.status, 'delivered', summary(row));
      assert.ok(row.proof?.length);
      assert.equal(row.release, site().active);
      return row;
    };
    const original = await passed(0);
    assert.ok(original.examplesApprovedAt);
    const accepted = await post(url, { deliveryId: original.id, deliveryAt: original.updatedAt, acceptDelivery: true });
    const since = new Date(Date.now() - 8 * 86400000).toISOString();
    store.put('local_settings', {
      ...accepted,
      verifiedAt: since,
      ownership: { ...accepted.ownership, weeklySince: since }
    });
    store.put('local_settings', { ...site(), outcomeWatch: { ...site().outcomeWatch, streak: 3 } });
    const weekly = await passed(1);
    assert.equal(weekly.ownership.parent, original.id);
    await post(url, feedback(weekly, 'Let me undo my edits.'));
    const good = await passed(2);
    assert.ok(good.examplesApprovedAt);
    await t.test(
      'a restore is bound to the exact version, project and Space, and undo reinstates its checks',
      async () => {
        const target = 'projects/' + project.id + '/private-site';
        const restore = () => ({ action: 'restore', updatedAt: site().updatedAt, restoreId: site().restorePoint.id });
        const original = restore();
        await post(target, { ...original, workspace: 'work' }, 409);
        await post(target, { ...original, restoreId: 'stale' }, 409);
        assert.equal((await post(target, original)).restored, weekly.release);
        await post(target, original, 409);
        assert.equal(site().objectiveId, weekly.id);
        assert.equal(site().restorePoint.undo, true);
        assert.equal((await post(target, restore())).restored, good.release);
        assert.equal(site().objectiveId, good.id);
        assert.equal(site().status, 'healthy');
        assert.equal(site().restoreHistory.length, 2);
      }
    );
    await t.test('a substituted promise or an unrelated review receipt cannot establish delivery', () => {
      assert.throws(() =>
        reviewedChain(store, project, { ...good, retainedOutcomes: good.retainedOutcomes?.slice(1) })
      );
      const review = store.get('runs', good.proof.at(-1).reviewRunId);
      assert.equal(review.reviewOf.customerSuite, suiteId(customerTasks(good)));
      store.put('runs', { ...review, reviewOf: { ...review.reviewOf, customerSuite: 'different' } });
      try {
        assert.throws(() => reviewedChain(store, project, good));
      } finally {
        store.put('runs', review);
      }
    });
    await post(url, feedback(good, 'Make the buttons bigger.'));
    const broken = await wait(3);
    const checks = row =>
      store
        .get('runs', row.proof.at(-1).checksRunId)
        .report.checks.filter(c => c.kind === 'customer-outcome')
        .map(c => c.digest)
        .sort();
    await t.test('both original examples are independently verified on the weekly release', () =>
      assert.deepEqual(checks(weekly), cases.slice(0, 4).map(outcomeId).sort())
    );
    await t.test('Undo works alongside all four unchanged earlier examples', () =>
      assert.deepEqual(checks(good), cases.map(outcomeId).sort())
    );
    await t.test('the independent reviewer receives the complete example instructions', () => {
      for (const c of cases) assert.ok(reviews[2].includes(JSON.stringify(c)), c.task);
    });
    await t.test('a missing blank-note warning cannot replace the last verified version', () => {
      assert.notEqual(broken.status, 'delivered', summary(broken));
      assert.equal(site().active, good.release);
      assert.ok(
        store
          .where('runs', 'ticketId', broken.ticketIds.at(-1))
          .some(r => r.report?.checks.some(c => c.digest === outcomeId(warning) && !c.passed))
      );
      assert.equal(reviews.length, 3);
    });
  }
);

test('display review asks once, sends the proposal with the current version and keeps a dated decision', async () => {
  const project = { id: 'display', workspace: 'personal', privateApp: true, name: 'Reminders' };
  const review = { kind: 'filter', before: 6, after: 2, proposal: 'bound', askedAt: '2026-03-01T10:00:00Z' };
  const goal = {
    projectId: project.id,
    id: 'goal',
    workspace: 'personal',
    provider: 'codex',
    status: 'awaiting_display',
    updatedAt: 'v2',
    createdAt: '2026-03-01T09:00:00Z',
    brief: 'Hide completed items.',
    displayReview: review
  };
  const data = { projects: [project], objectives: [goal], tickets: [], runs: [] };
  const state = { data, workspace: 'personal' };
  const html = String(managerCard(state, project, 0));
  assert.equal(html.match(/Compare saved items/g)?.length, 1);
  assert.doesNotMatch(html, /Approve this display change/);
  assert.match(html, /Keep the current version/);
  assert.match(html, /6 saved values.*2 in the update/);
  assert.doesNotMatch(
    JSON.stringify(projectHistory(data, 'personal', project.id)),
    /Customer approved the display change/
  );
  const removed = { words: ['<private reminder>'], checks: [true] };
  const retained = { words: ['Pending reminder'], checks: [false] };
  const preview = String(
    displayComparison(goal, {
      removed: [removed],
      before: [removed, retained],
      after: [retained],
      receipt: 'local'
    })
  );
  assert.match(preview, /Hidden in the update.*&lt;private reminder&gt;.*Ticked/);
  assert.match(preview, /Proposed update.*Pending reminder.*Unticked/);
  assert.doesNotMatch(preview, /<private reminder>/);
  assert.equal(preview.match(/Approve this display change/g)?.length, 1);
  const fields = { approveDisplay: goal.id, proposal: review.proposal, updatedAt: goal.updatedAt, receipt: 'local' };
  let sent;
  await submitObjective({ dataset: { objective: project.id } }, fields, state, async (path, body) => {
    sent = { path, body };
  });
  assert.deepEqual(sent, {
    path: '/api/projects/display/objectives',
    body: { ...fields, workspace: 'personal', approve: true }
  });
  goal.status = 'building';
  goal.displayReview = null;
  goal.displayDecisions = [{ ...review, approvedAt: '2026-03-01T11:00:00Z' }];
  assert.match(JSON.stringify(projectHistory(data, 'personal', project.id)), /Customer approved the display change/);
  assert.doesNotMatch(String(managerCard(state, project, 0)), /Approve this display change/);
});
