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
  const hint = { hidden: true };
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
  return { ui, state, mission, project, care, render, requests, hint, product };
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
