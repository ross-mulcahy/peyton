import assert from 'node:assert/strict';
import test from 'node:test';
import { createGoalBuild } from '../public/goal-build.js';

function fixture() {
  const project = { id: 'deck', name: 'Deck', workspace: 'personal', goalProject: true, goalSelfHosted: true };
  const mission = {
    projectId: 'deck',
    status: 'finished',
    delivery: { hash: 'verified', files: 2, tests: { count: 10 } }
  };
  const care = { status: 'off', enabled: false, remaining: 1 };
  const state = {
    workspace: 'personal',
    data: { projects: [project], autopilot: [mission], goalCare: { deck: care }, linuxHost: true }
  };
  const product = Object.assign(new EventTarget(), { value: 'auto' });
  const maintenance = Object.assign(new EventTarget(), { checked: true });
  const roadmap = Object.assign(new EventTarget(), { checked: true });
  const continuous = {};
  const hint = {
    hidden: true,
    querySelector: selector =>
      ({ '[name="care"]': maintenance, '[name="roadmap"]': roadmap, '[name="continuous"]': continuous })[selector]
  };
  const requests = [];
  const ui = createGoalBuild({
    state,
    api: async (url, body) => requests.push([url, body]),
    notify: () => {},
    refresh: async () => {},
    modal: {
      close: () => (state.dialog = null),
      querySelector: selector => (selector === '#self-hosted-hint' ? hint : product)
    },
    openDialog: (kind, key, title, markup) => (state.dialog = { kind, key, markup })
  });
  const render = (runs = []) => String(ui.view([{ project, mission }], runs));
  return { ui, state, mission, project, care, render, requests, hint, product, maintenance, roadmap, continuous };
}

test('maintenance is visible by default only when a new Personal self-hosted goal is selected', async () => {
  const { ui, state, requests, hint, product } = fixture();
  await ui.handle('goal-build', '');
  assert.match(state.dialog.markup, /name="care" checked/);
  assert.match(state.dialog.markup, /per 24 hours.*20 minutes and 2 million tokens/);
  product.value = 'self-hosted';
  product.dispatchEvent(new Event('change'));
  assert.equal(hint.hidden, false);
  const submit = async (key, product, care) => {
    await ui.submit(
      { id: 'goal-build-form' },
      { product, care, goal: 'Create app', maxMinutes: 50, maxTokens: 400000 },
      { kind: 'goal-build', key }
    );
    return requests.at(-1)[1];
  };
  assert.equal((await submit('', 'self-hosted', 'on')).care, true);
  assert.equal('care' in (await submit('', 'self-hosted')), false);
  product.value = 'node';
  product.dispatchEvent(new Event('change'));
  assert.equal(hint.hidden, true);
  assert.equal('care' in (await submit('', 'node', 'on')), false);
  assert.equal('care' in (await submit('deck', 'self-hosted', 'on')), false);
});

test('maintenance settings stay with the current delivered site and never start from stale controls', async () => {
  const { ui, state, mission, project, care, render, requests } = fixture();
  assert.match(render(), /Enable maintenance/);
  await ui.handle('care-enable', 'deck');
  Object.assign(care, {
    status: 'rolled_back',
    enabled: true,
    detail: '<private>',
    checkedAt: '2026-01-01T10:00:00Z',
    remaining: 0
  });
  assert.match(render(), /Rolled back.*Last checked/);
  assert.match(render(), /&lt;private&gt;/);
  assert.match(render(), /limit reached/);
  await assert.rejects(ui.handle('care-enable', 'deck'), /Refresh/);
  await ui.handle('care-pause', 'deck');
  Object.assign(care, { status: 'paused', enabled: false, briefPending: true });
  assert.match(render(), /Improvement queued/);
  assert.match(render(), /Resume maintenance/);
  for (const set of [
    () => (state.workspace = 'work'),
    () => {
      state.workspace = 'personal';
      mission.status = 'running';
    },
    () => {
      mission.status = 'finished';
      project.deletedAt = 'yesterday';
    },
    () => {
      delete project.deletedAt;
      delete state.data.goalCare.deck;
    }
  ]) {
    set();
    assert.doesNotMatch(render(), /Maintenance ·|care-enable/);
    await assert.rejects(ui.handle('care-enable', 'deck'), /Refresh/);
  }
  assert.deepEqual(
    requests,
    [true, false].map(enabled => ['/api/goals/care', { projectId: 'deck', enabled }])
  );
});

test('one-time improvement submissions reject stale, duplicate and invalid briefs', async () => {
  const { ui, state, care, requests, render } = fixture();
  Object.assign(care, { enabled: true, status: 'watching' });
  assert.match(render(), /Plan improvement/);
  await ui.handle('care-plan', 'deck');
  const dialog = state.dialog;
  const submit = brief => ui.submit({ id: 'goal-care-form' }, { brief }, dialog);
  await assert.rejects(submit('  '), /1,000/);
  await assert.rejects(submit('x'.repeat(1001)), /1,000/);
  care.briefPending = true;
  assert.doesNotMatch(render(), /Plan improvement/);
  await assert.rejects(submit('Another'), /Refresh/);
  care.briefPending = false;
  await submit('  Add a filter.  ');
  assert.equal(state.dialog, null);
  await assert.rejects(submit('Repeat'), /Reopen/);
  assert.deepEqual(requests, [['/api/goals/care', { projectId: 'deck', enabled: true, brief: 'Add a filter.' }]]);
});

test('only the matching active server delivery gets a site link and active label', () => {
  const { state, mission, project, render } = fixture();
  assert.match(render(), /Local build ready/);
  state.data.guestSites = { deck: 'https://deck.example.test' };
  assert.match(render(), /Active server release/);
  assert.match(render(), /Open self-hosted app/);
  for (const change of [
    () => (state.data.guestSites.deck = 'http://deck.example.test'),
    () => {
      state.data.guestSites.deck = 'https://deck.example.test';
      mission.projectId = 'previous';
    },
    () => {
      mission.projectId = 'deck';
      project.restoredAt = 'today';
    },
    () => {
      delete project.restoredAt;
      state.workspace = 'work';
    }
  ]) {
    change();
    assert.doesNotMatch(render(), /Active server release|Open self-hosted app/);
  }
});

test('maintenance distinguishes production recovery from isolated checks and tracks each allowance', () => {
  const { care, render, state } = fixture();
  Object.assign(care, {
    enabled: true,
    status: 'healthy',
    detail: 'Isolated checks passed.',
    incidentRemaining: 1,
    remaining: 0
  });
  assert.doesNotMatch(render(), /Production recovery/);
  assert.match(render(), /Maintenance build limit reached\. One production repair available\./);
  Object.assign(care, {
    remaining: 1,
    incidentRemaining: 0,
    status: 'repairing',
    inFlight: true,
    followUpId: 'repair',
    recoveryPhase: 'incident'
  });
  state.data.projects.push({ id: 'repair', workspace: 'personal', previousProjectId: 'deck', name: 'Repair <site>' });
  assert.match(render(), /Production failure confirmed/);
  assert.match(render(), /Follow-up · Repair &lt;site&gt;/);
  assert.match(render(), /One maintenance build available\. Production repair limit reached\./);
  care.recoveryPhase = 'verifying';
  assert.match(render(), /Two successful checks are required/);
  assert.doesNotMatch(render(), /passed both/);
  care.recoveryPhase = 'held';
  assert.match(render(), /Deployment is on hold/);
  care.recoveryPhase = 'resolved';
  assert.match(render(), /passed both production checks/);
  state.workspace = 'work';
  assert.doesNotMatch(render(), /Production recovery|Follow-up ·/);
});

test('backlog follows server priority and dismissals target a current pending item by stable ID', async () => {
  const { ui, care, render, requests } = fixture();
  Object.assign(care, {
    enabled: true,
    status: 'watching',
    briefCount: 1,
    briefPending: true,
    backlog: [
      {
        id: 'one',
        kind: 'brief',
        title: 'Requested improvement 1',
        reason: 'Queued',
        queuedAt: '2026-03-11T12:00:00Z',
        brief: 'private instructions'
      },
      { id: 'quality:2', kind: 'quality', title: 'Check "reload"', reason: 'Missing <evidence>' }
    ]
  });
  const markup = render();
  assert.match(markup, /Backlog · 2 queued · Requested improvement 1/);
  assert.ok(markup.includes(new Date(care.backlog[0].queuedAt).toLocaleString()));
  assert.match(
    markup,
    /<strong>Requested improvement 1<\/strong>[\s\S]*Check &quot;reload&quot;.*Missing &lt;evidence&gt;/
  );
  assert.doesNotMatch(markup, /private instructions/);
  assert.match(markup, /data-id="deck:quality:2" aria-label="Dismiss Check &quot;reload&quot;"/);
  const dismiss = (key = 'deck:quality:2') => ui.handle('care-dismiss', key);
  await assert.rejects(dismiss('other:quality:2'), /Refresh/);
  await assert.rejects(dismiss('deck'), /Refresh/);
  care.inFlight = true;
  assert.doesNotMatch(render(), /care-dismiss|care-plan/);
  await assert.rejects(dismiss(), /Refresh/);
  Object.assign(care, { inFlight: false, enabled: false });
  assert.match(render(), /Backlog · 2 queued/);
  assert.doesNotMatch(render(), /care-dismiss|care-plan/);
  await assert.rejects(dismiss(), /Refresh/);
  care.enabled = true;
  care.backlog.shift();
  await assert.rejects(dismiss('deck:one'), /Refresh/);
  await dismiss();
  assert.deepEqual(requests, [['/api/goals/care', { projectId: 'deck', enabled: true, dismiss: 'quality:2' }]]);
});

test('requests append to the backlog until all request slots are full', async () => {
  const { ui, care, state, requests, render } = fixture();
  Object.assign(care, { enabled: true, status: 'watching', briefCount: 4, briefPending: true });
  assert.match(render(), /Plan improvement/);
  await ui.handle('care-plan', 'deck');
  assert.match(state.dialog.markup, /4 of 5 requests queued/);
  const submit = () => ui.submit({ id: 'goal-care-form' }, { brief: '  Test backups. ' }, state.dialog);
  care.briefCount = 5;
  assert.match(render(), /All 5 request slots are full/);
  assert.doesNotMatch(render(), /Plan improvement/);
  await assert.rejects(submit(), /Refresh/);
  await assert.rejects(ui.handle('care-plan', 'deck'), /Refresh/);
  care.briefCount = 4;
  await submit();
  assert.deepEqual(requests, [
    ['/api/goals/care', { projectId: 'deck', enabled: true, brief: 'Test backups.', append: true }]
  ]);
});

test('goal plan changes show the repair stage and link only the matching run', () => {
  const { state, mission, render } = fixture();
  state.data.tickets = [{ id: 'one', title: '<Check>' }];
  Object.assign(mission, {
    status: 'running',
    delivery: null,
    roadmap: { milestones: [{ checkpoint: 'one', epics: [] }] },
    progress: {
      counts: { running: 1, ready: 0, waiting: 0, held: 0, verified: 0 },
      rows: [{ id: 'one', status: 'running', waitingFor: [] }],
      criticalPath: ['one'],
      milestones: [{ verified: 0, total: 1 }],
      contained: true,
      replans: [
        { id: 'one', trigger: 'review', runId: 'other', stage: 'superseded' },
        { id: 'one', trigger: 'checks', runId: 'failed', stage: 'checks' }
      ]
    }
  });
  const markup = render(
    ['other', 'failed'].map(id => ({ id, projectId: id === 'other' ? 'old' : 'deck', ticketId: 'one' }))
  );
  assert.match(markup, /2 automatic replans/);
  assert.match(markup, /New tickets wait/);
  assert.match(markup, /#1 &lt;Check&gt; · Review requested changes · Replanned again/);
  assert.match(markup, /data-action="run" data-id="failed">Checks failed<\/button> · Rechecking the repair/);
  assert.doesNotMatch(markup, /data-id="other"/);
});

test('roadmap defaults on for new maintained Personal server goals and cannot leak from stale form controls', async () => {
  const { ui, state, requests, product, maintenance, roadmap, continuous } = fixture();
  await ui.handle('goal-build', '');
  assert.match(state.dialog.markup, /name="roadmap" checked/);
  assert.match(state.dialog.markup, /name="continuous" checked/);
  assert.match(state.dialog.markup, /3 minutes and 100,000 tokens/);
  assert.ok(maintenance.disabled && roadmap.disabled && continuous.disabled);
  product.value = 'self-hosted';
  product.dispatchEvent(new Event('change'));
  assert.ok(!maintenance.disabled && !roadmap.disabled && !continuous.disabled);
  roadmap.checked = false;
  roadmap.dispatchEvent(new Event('change'));
  assert.equal(continuous.disabled, true);
  roadmap.checked = true;
  roadmap.dispatchEvent(new Event('change'));
  assert.equal(continuous.disabled, false);
  const send = async (values, key = '') => {
    await ui.submit(
      { id: 'goal-build-form' },
      {
        product: 'self-hosted',
        care: 'on',
        roadmap: 'on',
        continuous: 'on',
        goal: 'Test',
        maxMinutes: 50,
        maxTokens: 400000,
        ...values
      },
      { kind: 'goal-build', key }
    );
    return requests.at(-1)[1];
  };
  const auto = await send({});
  assert.ok(auto.roadmap && auto.continuous);
  const once = await send({ continuous: undefined });
  assert.ok(once.roadmap && !('continuous' in once));
  const maintenanceOnly = await send({ roadmap: undefined });
  assert.ok(maintenanceOnly.care && !('roadmap' in maintenanceOnly) && !('continuous' in maintenanceOnly));
  maintenance.checked = false;
  maintenance.dispatchEvent(new Event('change'));
  assert.ok(roadmap.disabled && continuous.disabled);
  assert.ok(!('roadmap' in (await send({ care: undefined }))));
  assert.ok(!('roadmap' in (await send({ product: 'auto' }))));
  assert.ok(!('roadmap' in (await send({}, 'deck'))));
  state.workspace = 'work';
  await ui.handle('goal-build', '');
  assert.doesNotMatch(state.dialog.markup, /name="roadmap"|name="continuous"/);
  assert.ok(!('roadmap' in (await send({}))));
});

test('continuous renewal retains the current queue and ignores stale or inactive controls', async () => {
  const { render, ui, care, requests } = fixture();
  Object.assign(care, {
    enabled: true,
    roadmap: true,
    roadmapStatus: 'planned',
    continuous: false,
    cycleCount: 2,
    backlog: [{ id: 'one', kind: 'feature', priority: 1, title: 'Manage inventory', target: 'saveSuccess' }]
  });
  assert.match(render(), /Renew roadmap automatically/);
  assert.match(render(), /Target.*share of successful saves/);
  assert.doesNotMatch(render(), /Next automatic cycle|care-continuous-off/);
  await ui.handle('care-continuous-on', 'deck');
  care.continuous = true;
  care.renewAt = '2026-10-10T12:00:00Z';
  assert.match(render(), /Auto-renewal on/);
  assert.match(render(), /Planning cycles · 2/);
  assert.match(render(), /Next automatic cycle eligible from/);
  assert.match(render(), /seven days/);
  assert.match(render(), /Turn off auto-renewal/);
  await assert.rejects(ui.handle('care-continuous-on', 'deck'), /Refresh/);
  await ui.handle('care-continuous-off', 'deck');
  for (const change of [
    { inFlight: true },
    { enabled: false },
    { roadmap: false },
    { roadmapStatus: 'planning' },
    { continuous: undefined }
  ]) {
    const before = { ...care };
    Object.assign(care, change);
    assert.doesNotMatch(render(), /care-continuous-/);
    for (const action of ['care-continuous-on', 'care-continuous-off'])
      await assert.rejects(ui.handle(action, 'deck'), /Refresh/);
    Object.assign(care, before);
  }
  assert.deepEqual(
    requests,
    [true, false].map(continuous => [
      '/api/goals/care',
      { projectId: 'deck', enabled: true, roadmap: true, continuous }
    ])
  );
});

test('save outcomes distinguish delivery verification from release-wide evidence and handle missing samples', () => {
  const { render, care, state } = fixture();
  Object.assign(care, {
    enabled: true,
    roadmap: true,
    roadmapStatus: 'complete',
    roadmapArchive: [{ status: 'verified', title: 'Save safely' }]
  });
  assert.doesNotMatch(render(), /Save success/);
  care.productSignal = {
    metric: 'saveSuccess',
    current: { attempts: 2, succeeded: 1, conflicts: 1, days: 1 },
    previous: null,
    signal: 'insufficient',
    changePp: null
  };
  assert.match(render(), /Gathering evidence/);
  assert.match(render(), /five save attempts on each release/);
  assert.doesNotMatch(render(), /Previous release|percentage points/);
  care.productSignal.previous = { attempts: 10, succeeded: 9, conflicts: 1, days: 3 };
  Object.assign(care.productSignal, {
    current: { attempts: 5, succeeded: 3, conflicts: 2, days: 2 },
    signal: 'declined',
    changePp: -30
  });
  care.productOutcome = { title: 'Save <draft>', status: 'improved', changePp: 10 };
  assert.match(render(), /Save success · Declined · -30 percentage points/);
  assert.match(render(), /3 of 5 saves succeeded · 2 conflicts/);
  assert.match(render(), /9 of 10 saves succeeded · 1 conflict/);
  assert.match(render(), /Save &lt;draft&gt;.*Improved · \+10 percentage points/);
  assert.match(render(), /Delivery verified/);
  assert.doesNotMatch(render(), /<draft>/);
  care.productSignal = null;
  care.productOutcome = { title: 'Another feature', status: 'inconclusive', changePp: null };
  assert.match(render(), /Another feature.*Inconclusive/);
  assert.doesNotMatch(render(), /Gathering evidence/);
  state.workspace = 'work';
  assert.doesNotMatch(render(), /Save success|Another feature/);
});

test('roadmap history and priorities are escaped, ordered and limited to the project', async () => {
  const { render, ui, care, requests, state } = fixture();
  Object.assign(care, {
    enabled: true,
    status: 'watching',
    roadmap: true,
    roadmapStatus: 'planned',
    roadmapAt: '2026-10-01T10:00:00Z',
    roadmapRemaining: 0,
    roadmapUsage: 101,
    roadmapArchive: [
      { title: 'Started first', status: 'started' },
      { title: '<Finished>', status: 'verified' }
    ],
    backlog: [
      {
        id: 'p1',
        kind: 'feature',
        priority: 1,
        title: 'Share <notes>',
        reason: 'Make "sharing" easier',
        acceptance: '<script>run()</script>'
      },
      { id: 'p2', kind: 'feature', priority: 2, title: 'Save dates', reason: 'Never forget' }
    ]
  });
  const markup = render();
  assert.match(markup, /Feature roadmap · Priorities set · Delivery verified · &lt;Finished&gt;/);
  assert.match(markup, /Priority 1[\s\S]*Share &lt;notes&gt;[\s\S]*Priority 2[\s\S]*Save dates/);
  assert.match(markup, /Success criteria.*&lt;script&gt;run\(\)&lt;\/script&gt;/);
  assert.doesNotMatch(markup, /<script>|<Finished>|<notes>|care-renew/);
  assert.match(markup, /101 tokens/);
  assert.match(markup, /Stop roadmap and clear pending features/);
  await ui.handle('care-dismiss', 'deck:p1');
  assert.deepEqual(requests[0], ['/api/goals/care', { projectId: 'deck', enabled: true, dismiss: 'p1' }]);
  state.workspace = 'work';
  assert.doesNotMatch(render(), /Feature roadmap|Finished|Save dates/);
  await assert.rejects(ui.handle('care-roadmap-off', 'deck'), /Refresh/);
});

test('feature controls reject stale clicks, keep maintenance separate and renew only after the cycle ends', async () => {
  const { render, ui, care, requests } = fixture();
  Object.assign(care, { enabled: true, status: 'healthy', roadmap: false, roadmapStatus: 'off', roadmapRemaining: 1 });
  assert.match(render(), /Enable feature roadmap/);
  await ui.handle('care-roadmap-on', 'deck');
  Object.assign(care, {
    roadmap: true,
    roadmapStatus: 'planning',
    backlog: [{ id: 'b', kind: 'brief', title: 'Request' }]
  });
  assert.doesNotMatch(render(), /care-roadmap-|care-renew|care-plan|care-dismiss/);
  for (const action of ['care-roadmap-on', 'care-roadmap-off', 'care-plan', 'care-renew'])
    await assert.rejects(ui.handle(action, 'deck'), /Refresh/);
  await assert.rejects(ui.handle('care-dismiss', 'deck:b'), /Refresh/);
  Object.assign(care, { roadmapStatus: 'complete', roadmapRemaining: 0 });
  assert.doesNotMatch(render(), /care-renew/);
  await assert.rejects(ui.handle('care-renew', 'deck'), /Refresh/);
  care.roadmapRemaining = 1;
  assert.match(render(), /Plan next features/);
  await ui.handle('care-renew', 'deck');
  care.inFlight = true;
  await assert.rejects(ui.handle('care-renew', 'deck'), /Refresh/);
  care.inFlight = false;
  care.backlog = [{ id: 'p', kind: 'feature' }];
  await assert.rejects(ui.handle('care-renew', 'deck'), /Refresh/);
  await ui.handle('care-roadmap-off', 'deck');
  assert.deepEqual(
    requests,
    [{ roadmap: true }, { roadmap: true, renew: true }, { roadmap: false }].map(fields => [
      '/api/goals/care',
      { projectId: 'deck', enabled: true, ...fields }
    ])
  );
});

test('a handoff suppresses stale maintenance and feedback controls, and an imported root can continue development', async () => {
  const { render, ui, care, project, state, requests } = fixture();
  Object.assign(care, { enabled: true, status: 'healthy', roadmap: true, roadmapStatus: 'planned' });
  state.data.guestSites = { deck: 'https://demo.example.test' };
  await ui.handle('goal-build', 'deck');
  const dialog = state.dialog;
  project.goalHandedOff = true;
  assert.match(render(), /Ownership handed off/);
  assert.doesNotMatch(render(), /Maintenance ·|Feature roadmap|Give feedback|Open self-hosted app/);
  await assert.rejects(ui.handle('care-pause', 'deck'), /Refresh/);
  await assert.rejects(ui.handle('goal-build', 'deck'), /receiving coordinator/);
  await assert.rejects(ui.submit({ id: 'goal-build-form' }, { goal: 'Update' }, dialog), /receiving coordinator/);
  assert.equal(requests.length, 0);
  Object.assign(project, { goalHandedOff: false, goalImported: true });
  assert.match(render(), /Imported verified build/);
  assert.match(render(), /Maintenance ·/);
  assert.match(render(), /Give feedback/);
});

test('restructured tickets link preparation to integration in the current plan only', () => {
  const { state, mission, render } = fixture();
  state.data.tickets = [
    { id: 'part', title: 'Prepare <feature>' },
    { id: 'finish', title: 'Integrate' }
  ];
  Object.assign(mission, {
    status: 'running',
    delivery: null,
    restructures: [
      { original: 1, reason: 'roadmap', prepId: 'part', integrationId: 'finish' },
      { original: 2, reason: 'recovery', prepId: 'stale', integrationId: 'finish' }
    ],
    roadmap: { milestones: [{ checkpoint: 'finish', epics: [['part']] }] },
    progress: {
      counts: { running: 1, ready: 0, waiting: 1, held: 0, verified: 0 },
      rows: [
        { id: 'part', status: 'running', waitingFor: [] },
        { id: 'finish', status: 'waiting', waitingFor: ['part'] }
      ],
      criticalPath: ['part', 'finish'],
      milestones: [{ verified: 0, total: 2 }]
    }
  });
  const markup = render();
  assert.match(markup, /Peyton split 1 planned ticket/);
  assert.match(markup, /Original ticket 1 · Roadmap feature/);
  assert.match(markup, /Preparation · #1 Prepare &lt;feature&gt; · Running/);
  assert.match(markup, /Integration · #2 Integrate · Waiting · Needs #1/);
  assert.doesNotMatch(markup, /Original ticket 2|<feature>/);
});

test('shared limits and project grants only accompany eligible Personal deliveries', () => {
  const { render, state, care, project } = fixture();
  state.data.goalPortfolio = {
    projects: 2,
    workers: 8,
    activeBuilds: 2,
    buildSlots: 4,
    remaining: 2,
    limit: 4,
    incidentRemaining: 1,
    incidentLimit: 2,
    plannerRemaining: 3,
    plannerLimit: 6
  };
  Object.assign(care, {
    enabled: true,
    incidentRemaining: 1,
    allocation: { workers: 4, maxTokens: 2000000, status: 'eligible' }
  });
  const granted = render();
  assert.match(granted, /Active builds<\/dt><dd>2 of 4/);
  assert.match(granted, /Maintenance portfolio · 2 projects/);
  assert.match(granted, /Worker limit<\/dt><dd>8/);
  assert.match(granted, /Builds left<\/dt><dd>2 of 4/);
  assert.match(granted, /Repairs left<\/dt><dd>1 of 2/);
  assert.match(granted, /Planning turns left<\/dt><dd>3 of 6/);
  assert.ok(granted.includes('Build allowance · Up to 4 ticket workers · ' + (2000000).toLocaleString() + ' tokens'));
  state.data.goalPortfolio.remaining = 0;
  care.allocation.status = 'waiting';
  assert.match(render(), /Builds left<\/dt><dd>0 of 4/);
  assert.match(render(), /Waiting for the next build allowance/);
  care.allocation = { status: 'active', workers: 1, maxTokens: 1000000 };
  assert.match(render(), /Current build · Up to 1 ticket worker ·/);
  care.enabled = false;
  assert.doesNotMatch(render(), /Maintenance portfolio|ticket worker ·/);
  care.enabled = true;
  project.goalHandedOff = true;
  assert.doesNotMatch(render(), /Maintenance portfolio|ticket worker ·/);
  project.goalHandedOff = false;
  state.workspace = 'work';
  assert.doesNotMatch(render(), /Maintenance portfolio|ticket worker ·/);
});

test('workflow evidence separates editor exits from persistence, counts feature views and omits unrecognised details', () => {
  const { render, state, care } = fixture();
  const current = {
    attempts: 5,
    succeeded: 3,
    cancelled: 1,
    friction: 2,
    days: 2,
    views: 4,
    features: { create: 3, edit: 2, search: 4, filter: 1, refresh: 0, inspect: 0, privateKey: 'sensitive' }
  };
  Object.assign(care, {
    enabled: true,
    journey: { metric: 'workflowCompletion', current, signal: 'insufficient' },
    backlog: [{ kind: 'feature', title: 'Review changes', target: 'workflowCompletion' }]
  });
  const initial = render();
  assert.match(initial, /Workflow completion · Gathering evidence/);
  assert.match(initial, /five editor exits on each release/);
  assert.match(initial, /Target.*share of edits completed/);
  assert.match(initial, /Completed edits<\/th><td>3 of 5/);
  assert.match(initial, /Discarded edits<\/th><td>1/);
  assert.match(initial, /validation errors or retries<\/th><td>2/);
  assert.match(initial, /Page views with an interaction<\/th><td>4/);
  assert.match(initial, /Filter<\/th><td>1/);
  assert.match(initial, /Inspect<\/th><td>0/);
  assert.doesNotMatch(initial, /privateKey|sensitive|Previous release|percentage points/);
  Object.assign(care.journey, {
    signal: 'improved',
    changePp: 20,
    previous: { ...current, succeeded: 2 }
  });
  care.productOutcome = { metric: 'workflowCompletion', title: '<Editor>', status: 'improved', changePp: 20 };
  care.productSignal = { metric: 'saveSuccess', current, signal: 'insufficient' };
  const compared = render();
  assert.match(compared, /Workflow completion · Improved · \+20 percentage points/);
  assert.match(compared, /Completed edits<\/th><td>3 of 5<\/td><td>2 of 5/);
  assert.match(compared, /&lt;Editor&gt;[\s\S]*Save success · Gathering evidence/);
  assert.equal(compared.match(/&lt;Editor&gt;/g).length, 1);
  assert.doesNotMatch(compared, /<Editor>|five editor exits/);
  care.journey = null;
  assert.match(render(), /Workflow completion · Last feature outcome/);
  assert.doesNotMatch(render(), /Completed edits/);
  state.workspace = 'work';
  assert.doesNotMatch(render(), /&lt;Editor&gt;|Workflow completion|share of edits/);
});

test('module extraction reports the measured change only on the matching verified release', () => {
  const { render, care, mission } = fixture();
  assert.doesNotMatch(render(), /Architecture ·/);
  care.architecture = { before: 320, after: 222, extracted: 102 };
  assert.match(render(), /Architecture · Module reduced from 320 to 222 statements/);
  assert.match(render(), /new module has 102 statements/);
  care.architecture.kind = 'sharedError';
  assert.match(render(), /shared error type/);
  care.architecture.kind = 'validation';
  assert.match(render(), /separately from network requests/);
  care.architecture.after = 320;
  assert.doesNotMatch(render(), /Architecture ·/);
  care.architecture.after = 222;
  mission.projectId = 'previous';
  assert.doesNotMatch(render(), /Architecture ·/);
});

test('search recovery is shown with its denominator and kept separate from save outcomes', () => {
  const { render, care } = fixture();
  const funnel = {
    lookups: 6,
    empty: 5,
    recovered: 3,
    edits: 2,
    completed: 1,
    validation: 1,
    corrected: 1,
    retries: 1,
    retrySuccess: 0,
    query: 'hidden query'
  };
  Object.assign(care, {
    enabled: true,
    journey: { metric: 'workflowCompletion', current: { funnel }, previous: {} },
    backlog: [{ kind: 'feature', title: 'Clear filters', target: 'lookupRecovery' }],
    productOutcome: { metric: 'lookupRecovery', title: 'Reset search', status: 'improved', changePp: 33 }
  });
  const output = render();
  assert.match(output, /Target.*empty search/);
  assert.match(output, /Search recovery measures/);
  assert.match(output, /Returned to results<\/th><td>3<\/td><td>—/);
  assert.match(output, /Completed after validation errors<\/th><td>1 of 1/);
  assert.doesNotMatch(output, /Save success ·|hidden query/);
});

test('Home shows worker placement, shared rules and changing comparisons without exposing host details', () => {
  const { render, state, care } = fixture();
  const at = '2026-03-19T10:00:00.000Z';
  state.data.goalPortfolio = {
    projects: 2,
    workers: 4,
    fleet: { local: 2, configured: 3, offloaded: 1, cooling: 1, alias: 'hidden-worker' }
  };
  Object.assign(care, {
    enabled: true,
    architecture: { kind: 'sharedGuard', before: 200, after: 195, extracted: 8 },
    productHistory: [
      { at, title: '<Quick search>', metric: 'lookupRecovery', changePp: 20, status: 'improved', initial: true },
      { at, title: '<Quick search>', metric: 'lookupRecovery', changePp: -7, status: 'stable', initial: false }
    ],
    productPolicy: [
      { metric: 'lookupRecovery', action: 'rethink', until: at },
      { metric: 'saveSuccess', action: 'cooldown', until: at }
    ]
  });
  const view = render();
  assert.match(view, /Remote coding<\/dt><dd>1 of 3/);
  assert.match(view, /Workers in backoff<\/dt><dd>1/);
  assert.match(view, /Two modules reduced from 200 to 195/);
  assert.match(view, /Feature outcomes · 2 observations/);
  assert.match(view, /Stable · -7 percentage points · Updated/);
  assert.match(view, /Targeted changes paused until/);
  assert.match(view, /Try a different approach/);
  assert.match(view, /&lt;Quick search&gt;/);
  assert.doesNotMatch(view, /hidden-worker|<Quick search>/);
});

test('delivery shows only matching verified remote work and counts recovered results', () => {
  const { mission, render } = fixture();
  mission.delivery.receipts = [{ tree: 'A', privateImport: { hash: 'B', worker: 1, recovered: true } }];
  assert.doesNotMatch(render(), /Remote coding/);
  mission.delivery.receipts.push({ tree: 'C', privateImport: { hash: 'C', worker: 2, recovered: true } });
  assert.match(render(), /Remote coding · 1 ticket verified/);
  assert.match(render(), /recovered 1 result after a disconnect/);
});

test('release comparisons disclose reversals and secondary declines without leaking private trial data', () => {
  const { care, render } = fixture();
  const t = {
    title: '<Draft>',
    metric: 'workflowCompletion',
    status: 'improved',
    changePp: 16,
    at: '2026-10-12T00:00:00.000Z',
    attempts: 32,
    baselineAttempts: 25,
    guardrail: 'saveSuccess',
    reliable: true,
    reversal: true,
    delivery: 'hidden-proof'
  };
  Object.assign(care, {
    enabled: true,
    productTrials: [
      { ...t, title: 'private', metric: 'rawMetric' },
      t,
      { ...t, title: 'Later', attempts: 10, reliable: false, guardrail: null, reversal: false }
    ]
  });
  const page = render();
  assert.match(page, /Last 90 days · 2 targeted releases/);
  assert.match(page, /32 observations against 25/);
  assert.match(page, /Save success declined/);
  assert.match(page, /Early result reversed/);
  assert.match(page, /Early evidence/);
  assert.match(page, /Later[\s\S]+&lt;Draft&gt;/);
  assert.doesNotMatch(page, /hidden-proof|<Draft>|rawMetric/);
});

test('weekly trends distinguish sustained decline from an initial sample and omit private evidence', () => {
  const { care, render } = fixture();
  const baselineAt = '2026-10-12T00:00:00.000Z';
  const base = {
    metric: 'saveSuccess',
    at: baselineAt,
    baselineAt,
    status: 'baseline',
    attempts: 24,
    baselineAttempts: 24,
    delivery: 'hidden-release'
  };
  const productWatch = [base, { ...base, metric: 'internal-counter' }, { ...base, status: 'internal-action' }];
  Object.assign(care, { enabled: true, productWatch });
  const first = render();
  assert.match(first, /Save success<\/strong> · Baseline established/);
  assert.doesNotMatch(first, /Sustained decline|internal-counter|internal-action|hidden-release|Baseline of/);
  productWatch.push({
    ...base,
    metric: 'workflowCompletion',
    status: 'declined',
    at: '2026-10-26T00:00:00.000Z',
    attempts: 36,
    changePp: -20
  });
  const next = render();
  assert.match(next, /Weekly trends · Sustained decline/);
  assert.match(next, /Completed edits<\/strong> · Sustained decline[\s\S]*-20 percentage points/);
  assert.match(next, /36 attempts · Baseline of 24/);
  assert.doesNotMatch(next, /hidden-release/);
});

test('Home explains why automatic work waits even after a promising early observation', () => {
  const { care, render } = fixture();
  Object.assign(care, {
    enabled: true,
    status: 'waiting',
    continuous: true,
    roadmap: true,
    roadmapRemaining: 0,
    productOutcome: { metric: 'saveSuccess', title: 'Keep both edits', status: 'improved', changePp: 20 },
    measurementUntil: '2026-03-15T00:00:00.000Z'
  });
  const waiting = render();
  assert.match(waiting, /Measuring save success until/);
  assert.match(waiting, /Repairs and your requests/);
  assert.match(waiting, /Improved · \+20 percentage points/);
  assert.doesNotMatch(waiting, /planning allowance renews/);
  care.measurementUntil = null;
  assert.doesNotMatch(render(), /Measuring save success until/);
  care.measurementUntil = 'invalid';
  assert.doesNotMatch(render(), /Measuring save success until/);
});
