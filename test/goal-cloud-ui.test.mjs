import assert from 'node:assert/strict';
import test from 'node:test';
import { createGoalBuild } from '../public/goal-build.js';

function setup(workspace = 'personal') {
  const project = { id: 'p', workspace, goalProject: true, goalWeb: true, goalCloud: true, goalApi: true };
  const state = { workspace, data: { projects: [project], tickets: [] } };
  const requests = [];
  const product = Object.assign(new EventTarget(), { value: 'auto' });
  const team = {},
    start = {};
  const panel = { querySelector: selector => selector === '[name="cloudTeam"]' && team };
  const elements = {
    '#goal-cloud-options': panel,
    '[name="product"]': product,
    '#goal-build-form button[type="submit"]': start
  };
  const ui = createGoalBuild({
    state,
    api: async (path, body) => requests.push({ path, body }),
    refresh: async () => {},
    notify: () => {},
    openDialog: (kind, key, title, markup) => {
      state.dialog = { kind, key, markup };
    },
    modal: { close() {}, querySelector: selector => elements[selector] }
  });
  const submit = (cloudTeam, product = 'cloud') =>
    ui.submit(
      { id: 'goal-build-form' },
      { product, cloudTeam, goal: 'Example board', maxTokens: '30000', maxMinutes: '60' },
      state.dialog
    );
  const delivery = { hash: 'verified', files: 2, tests: { count: 6 }, viewports: ['desktop', 'mobile'] };
  const view = cloud => String(ui.view([{ project, mission: { delivery, cloud } }], []));
  return { ui, view, state, project, product, team, start, panel, requests, submit };
}

test('Personal offers explicit public delivery with a required team only while selected', async () => {
  const { ui, state, product, panel, team, start, requests, submit } = setup();
  await ui.handle('goal-build', '');
  const { markup } = state.dialog;
  assert.match(markup, /value="cloud"/);
  assert.match(markup, /fictional, non-sensitive data/);
  assert.match(markup, /24 KiB per anonymous workspace/);
  assert.match(markup, /signed-in Spacefast CLI and Gitleaks/);
  assert.match(markup, /four workers.*32 tickets/);
  assert.ok(panel.hidden && team.disabled && !team.required);
  product.value = 'cloud';
  product.dispatchEvent(new Event('change'));
  assert.ok(!panel.hidden && !team.disabled && team.required);
  assert.match(start.textContent, /publish publicly/);
  for (const slug of [undefined, '', '-a', 'a-', 'UPPER', 'two teams', 'a.b', 'a'.repeat(64)]) {
    await assert.rejects(submit(slug), /Spacefast team slug/);
  }
  assert.equal(requests.length, 0);
  await submit(' demo-1 ');
  assert.equal(requests[0].path, '/api/goals');
  assert.equal(requests[0].body.cloudTeam, 'demo-1');
  assert.equal(requests[0].body.product, 'cloud');
  product.value = 'web';
  product.dispatchEvent(new Event('change'));
  assert.ok(panel.hidden && team.disabled && !team.required);
  assert.equal(start.textContent, 'Start build');
  await submit('demo-1', 'web');
  assert.equal('cloudTeam' in requests[1].body, false);
});

test('Work and feedback do not offer cloud publishing or forward stale cloud options', async () => {
  const work = setup('work');
  await work.ui.handle('goal-build', '');
  assert.doesNotMatch(work.state.dialog.markup, /value="cloud"|cloudTeam/);
  await assert.rejects(work.submit('demo-1'), /Personal/);
  assert.equal(work.requests.length, 0);
  const { ui, state, submit, requests, project, view } = setup();
  await ui.handle('goal-build', 'p');
  assert.match(state.dialog.markup, /leaves the public site unchanged/);
  assert.doesNotMatch(state.dialog.markup, /name="product"|cloudTeam/);
  await submit('demo-1');
  assert.equal(requests[0].body.previousProjectId, 'p');
  assert.equal('product' in requests[0].body, false);
  assert.equal('cloudTeam' in requests[0].body, false);
  project.previousProjectId = 'original';
  delete project.goalCloud;
  state.data.goalDeployments = { p: { status: 'online', url: 'http://127.0.0.1:32100/' } };
  const markup = view({ status: 'live', hash: 'verified', url: 'https://demo.space.fast/' });
  assert.match(markup, /Open local app/);
  assert.match(markup, /held in memory/);
  assert.doesNotMatch(markup, /Open public app|Preview app/);
  await assert.rejects(ui.handle('goal-preview', 'p'), /local app/);
});

test('Home distinguishes local success and publishing from live verified public delivery', () => {
  const { view } = setup();
  const receipt = { status: 'live', hash: 'verified', url: 'https://demo.space.fast/', audience: 'Public <all>' };
  const markup = view(receipt);
  assert.match(markup, /Live on Spacefast/);
  assert.match(markup, /Public &lt;all&gt;/);
  assert.match(markup, /href="https:\/\/demo\.space\.fast\/"/);
  assert.doesNotMatch(markup, /Preview app/);
  assert.match(view({ ...receipt, url: 'https://demo.sub.spacefast.com' }), /Open public app/);
  const blocked = view({ ...receipt, status: 'blocked', reason: '<failed>' });
  assert.match(blocked, /Local build ready/);
  assert.match(blocked, /Publication blocked/);
  assert.match(blocked, /&lt;failed&gt;/);
  const publishing = view({ ...receipt, status: 'publishing' });
  assert.match(publishing, /Publishing to Spacefast/);
  for (const invalid of [blocked, publishing, view(), view({ ...receipt, hash: 'previous' })]) {
    assert.doesNotMatch(invalid, /Live on Spacefast|Open public app|href=/);
  }
  for (const url of [
    'http://demo.space.fast/',
    'https://user@demo.space.fast/',
    'https://demo.space.fast.evil/',
    'https://demo.space.fast/path',
    'https://demo.space.fast:443/',
    'javascript:alert(1)'
  ]) {
    assert.doesNotMatch(view({ ...receipt, url }), /Live on Spacefast|Open public app|href=/);
  }
});

test('Home counts active independent tickets within the current project', () => {
  const { ui, project } = setup();
  const runs = [1, 2, 3, 4].map(ticketId => ({ projectId: project.id, ticketId, status: 'running' }));
  runs.push({ ...runs[0], projectId: 'other' }, { ...runs[0], status: 'finished' });
  const markup = String(ui.view([{ project, mission: { status: 'running' } }], runs));
  assert.match(markup, /Working on 4 independent tickets/);
});
