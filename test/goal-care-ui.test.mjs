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
