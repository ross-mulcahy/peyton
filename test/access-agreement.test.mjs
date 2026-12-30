import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createStore } from '../lib/store.mjs';
import { createPrivateApp } from '../lib/server/private-apps.mjs';
import { enqueueObjective } from '../lib/server/objectives.mjs';
import { privateAppPanel } from '../public/private-app.js';
import { temporaryWorkspace } from './temporary-workspace.mjs';

const workspace = 'personal',
  provider = 'codex';
const review = { enabled: true, provider };
const request = (brief, audience = undefined) => ({
  workspace,
  provider,
  audience,
  name: 'Equipment journal',
  brief,
  requestId: crypto.randomUUID(),
  approve: true
});
const accessQuestion = { status: 409, message: /only you.*this computer.*\?/i };

async function fixture(t) {
  const { dir, cleanup } = await temporaryWorkspace(t, 'peyton-private-access-');
  const dataDir = join(dir, 'temporary');
  const store = createStore(dataDir);
  cleanup.defer(() => store.close());
  store.put('local_settings', { id: 'review:personal', workspace, ...review });
  return {
    dataDir,
    store,
    goalRoot: join(dir, 'builds'),
    settings: {},
    projectPath: path => path,
    allowedProviders: () => [provider],
    objectives: { kick() {} }
  };
}

test('the private offer states where the result will open and who can use it before submission', () => {
  const panel = String(
    privateAppPanel({
      workspace,
      data: {
        reviewSettings: review,
        providerPolicies: { personal: [provider] },
        connections: { codex: { available: true } }
      }
    })
  );
  assert.match(panel, /only you.*this computer/i);
  assert.match(panel, /phone.*layout/i);
  assert.match(panel, /name="audience"/);
  assert.match(panel, /propose examples/i);
});
for (const [label, brief, audience] of [
  ['phone', 'Show my equipment history since yesterday. Make it work on my phone.'],
  ['two editors', 'If two people edit the same reminder, show both versions and protect their work.'],
  ['shared', 'I need a shared maintenance notebook.', 'local'],
  ['device', 'Open the dashboard from another device.'],
  ['group', 'Let our volunteers edit the same list together.'],
  ['guest', 'Give a colleague access to my notes.'],
  ['link', 'Share a link so others can sign in.'],
  ['explicit audience', 'Keep track of equipment.', 'connected']
]) {
  test('private creation pauses for ' + label + ' before creating a project or queueing work', async t => {
    const app = await fixture(t);
    await assert.rejects(createPrivateApp(app, request(brief, audience)), accessQuestion);
    assert.deepEqual(app.store.all('projects'), []);
    assert.deepEqual(app.store.all('runs'), []);
    assert.equal(existsSync(app.goalRoot), false);
  });
}

test('a local simulation, shared costs and narrow previews do not require a separate device', async t => {
  const app = await fixture(t);
  for (const brief of [
    'Track shared expenses. No shared access.',
    'Give me access to a list of my appointments and contact phone numbers.',
    'Try editing from two tabs on this computer. Check simultaneous edits.',
    'Preview a phone-sized screen and a mobile-friendly layout. No mobile access.'
  ]) {
    const project = await createPrivateApp(app, request(brief, 'local'));
    assert.equal(project.privateApp, true);
  }
});

test('a phone layout and phone number are local, but feedback requesting device or shared access must pause', async t => {
  const app = await fixture(t);
  const local = request('Store a contact phone number. Preview the phone-sized layout on this computer.', 'local');
  const project = await createPrivateApp(app, local);
  const goals = () =>
    app.store.where('local_settings', 'projectId', project.id).filter(r => r.id.startsWith('project-objective:'));
  assert.equal(goals().length, 1);
  const parent = app.store.put('local_settings', { ...goals()[0], status: 'delivered' });
  for (const brief of [
    'Let me edit this from my iPad.',
    'My partner and I need to update the same list.',
    'Add a second user.'
  ]) {
    assert.throws(
      () =>
        enqueueObjective(
          app,
          project,
          { ...request(brief), updatedAt: project.updatedAt },
          app.settings,
          'generate',
          parent.id
        ),
      accessQuestion
    );
  }
  assert.deepEqual(goals(), [parent]);
});

test('Build from goal explains the local address before submission', async () => {
  const { createGoalBuild } = await import('../public/goal-build.js');
  let dialog;
  const ui = createGoalBuild({
    state: { workspace, data: { projects: [] } },
    modal: {},
    openDialog: (kind, key, title, markup) => {
      dialog = markup;
    }
  });
  await ui.handle('goal-build');
  assert.match(dialog, /local web apps.*this computer.*phone/i);
});

test('local web and automatic build requests cannot silently substitute a local address for a shared app', async t => {
  const { startGoal } = await import('../lib/goal-delivery.mjs');
  const app = await fixture(t);
  const calls = [];
  app.hasActive = () => false;
  app.queue = { preferences: () => ({ paused: false }) };
  app.startRun = async input => {
    calls.push(input.type);
    return { id: 'plan' };
  };
  const goal = 'I want a dashboard on my smartphone.';
  for (const product of ['web', 'auto']) {
    await assert.rejects(startGoal(app, { workspace, goal, product }), accessQuestion);
  }
  assert.deepEqual(calls, []);
  assert.equal(existsSync(app.goalRoot), false);
  const tool = await startGoal(app, { workspace, goal: 'Create a shared validation module with tests.' });
  assert.equal(app.store.get('projects', tool.projectId).goalWeb, false);
  // A separate, explicitly chosen hosting target is allowed to reach planning.
  const next = await startGoal(app, { workspace, goal, product: 'self-hosted' });
  assert.equal(app.store.get('projects', next.projectId).goalSelfHosted, true);
  assert.deepEqual(calls, ['scope', 'scope']);
});

test('private goals cannot skip the example agreement by omitting delivery checks', async t => {
  const app = await fixture(t);
  const project = await createPrivateApp(app, request('Create a maintenance log.'));
  assert.throws(
    () =>
      enqueueObjective(
        app,
        project,
        { ...request('Add filters.'), updatedAt: project.updatedAt },
        app.settings,
        undefined
      ),
    /private app checks/i
  );
});
