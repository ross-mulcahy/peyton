import assert from 'node:assert/strict';
import test from 'node:test';
import { createGoalBuild } from '../public/goal-build.js';

function setup(workspace = 'personal', answer = () => ({})) {
  const project = { id: 'p', workspace, goalProject: true, goalWeb: true, goalCloud: true, goalApi: true };
  const state = { workspace, data: { projects: [project], tickets: [] } };
  const requests = [];
  const product = Object.assign(new EventTarget(), { value: 'auto' });
  const team = {
      setAttribute(name, value) {
        this[name] = value;
      }
    },
    start = {},
    demo = {},
    persistent = {};
  const panel = {
    querySelector: selector =>
      ({
        '[name="cloudTeam"]': state.dialog.markup.includes('name="cloudTeam"') ? team : null,
        '#cloud-audience': demo,
        '#persistent-audience': persistent
      })[selector]
  };
  const elements = {
    '#goal-cloud-options': panel,
    '[name="product"]': product,
    '#goal-build-form button[type="submit"]': start
  };
  const modal = Object.assign(new EventTarget(), {
    open: false,
    close() {
      this.open = false;
      this.dispatchEvent(new Event('close'));
    },
    querySelector: selector => elements[selector]
  });
  const ui = createGoalBuild({
    state,
    api: async (path, body) => {
      requests.push({ path, body });
      return answer(body);
    },
    refresh: async () => {},
    notify: () => {},
    openDialog: (kind, key, title, markup) => {
      modal.open = true;
      state.dialog = { kind, key, markup };
    },
    modal
  });
  const submit = (cloudTeam, product = 'cloud') =>
    ui.submit(
      { id: 'goal-build-form' },
      { product, cloudTeam, goal: 'Example board', maxTokens: '30000', maxMinutes: '60' },
      state.dialog
    );
  const delivery = { hash: 'verified', files: 2, tests: { count: 6 }, viewports: ['desktop', 'mobile'] };
  const view = cloud => {
    const mission = { projectId: project.id, status: 'finished', delivery, cloud };
    state.data.autopilot = [mission];
    return String(ui.view([{ project, mission }], []));
  };
  return { ui, view, state, project, product, team, start, panel, requests, submit, demo, persistent, modal, elements };
}

test('Personal offers explicit public delivery with a required team only while selected', async () => {
  const { ui, state, product, panel, team, start, requests, submit } = setup();
  await ui.handle('goal-build', '');
  const { markup } = state.dialog;
  assert.match(markup, /value="cloud"/);
  assert.match(markup, /fictional, non-sensitive data/);
  assert.match(markup, /24 KiB per anonymous workspace/);
  assert.match(markup, /signed-in Spacefast CLI and Gitleaks/);
  assert.match(markup, /16 workers.*64 tickets/);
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

test('Work and demo feedback do not offer cloud publishing or forward stale cloud options', async () => {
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

function hostedProject(answer) {
  const ui = setup('personal', answer);
  Object.assign(ui.project, {
    goalPersistent: true,
    cloudRoot: 'root',
    cloudTeam: 'demo-1',
    previousProjectId: 'original'
  });
  const receipt = {
    status: 'live',
    versionId: 'ver_abc',
    spaceId: 'spc_abc',
    team: 'demo-1',
    root: 'root',
    hash: 'verified',
    url: 'https://demo.space.fast/',
    previousProjectId: 'original'
  };
  const markup = ui.view(receipt);
  return { ...ui, receipt, markup };
}

test('Personal hosted builds require an explicit team and explain public assets and private storage', async () => {
  const { ui, state, product, persistent, demo, team, start, requests, submit } = setup();
  await ui.handle('goal-build', '');
  assert.match(state.dialog.markup, /value="persistent"/);
  assert.match(
    state.dialog.markup,
    /files are public.*owner.*SQL.*24 KiB.*no expiry.*three previous.*this Mac.*30 days/
  );
  product.value = 'persistent';
  product.dispatchEvent(new Event('change'));
  assert.ok(demo.hidden && !persistent.hidden && team.required && !team.disabled);
  assert.match(team['aria-describedby'], /^persistent-audience/);
  assert.match(start.textContent, /publish hosted app/);
  await assert.rejects(submit('', 'persistent'), /team slug/);
  await submit(' alpha-team ', 'persistent');
  assert.equal(requests[0].body.cloudTeam, 'alpha-team');
  assert.equal(requests[0].body.product, 'persistent');
  const work = setup('work');
  await work.ui.handle('goal-build', '');
  assert.doesNotMatch(work.state.dialog.markup, /persistent/);
  await assert.rejects(work.submit('alpha-team', 'persistent'), /Personal/);
  assert.equal(work.requests.length, 0);
});

test('hosted feedback defaults to local and only updates the same project lineage when selected', async () => {
  const { ui, state, product, submit, requests, receipt, view, start } = hostedProject();
  await ui.handle('goal-build', 'p');
  assert.match(state.dialog.markup, /value="">Local revision only.*value="persistent">Update/);
  assert.doesNotMatch(state.dialog.markup, /cloudTeam|value="cloud"/);
  await submit('stale', '');
  assert.equal(requests[0].body.previousProjectId, 'p');
  assert.equal('product' in requests[0].body, false);
  assert.equal('cloudTeam' in requests[0].body, false);
  product.value = 'persistent';
  product.dispatchEvent(new Event('change'));
  assert.match(start.textContent, /update hosted app/);
  await submit('stale', 'persistent');
  assert.equal(requests[1].body.previousProjectId, 'p');
  assert.equal(requests[1].body.product, 'persistent');
  assert.equal('cloudTeam' in requests[1].body, false);
  view({ ...receipt, status: 'superseded' });
  await assert.rejects(submit('stale', 'persistent'), /Refresh/);
  await ui.handle('goal-build', 'p');
  assert.doesNotMatch(state.dialog.markup, /value="persistent"/);
  assert.equal(requests.length, 2);
});

test('hosted release commands use the live version, server-resolved target and no direct link', async () => {
  const { ui, markup, requests, receipt, view } = hostedProject();
  assert.match(markup, /Open hosted app/);
  assert.match(markup, /Roll back to previous version/);
  assert.match(markup, /Saved data stays unchanged/);
  assert.doesNotMatch(markup, /href=|Open public app|Restore next version|Preview app/);
  await ui.handle('goal-open', 'p');
  await ui.handle('goal-rollback', 'p');
  await assert.rejects(ui.handle('goal-restore', 'p'), /Refresh/);
  const updated = view({ ...receipt, previousProjectId: undefined, nextProjectId: 'released' });
  assert.match(updated, /Restore next version/);
  assert.doesNotMatch(updated, /Roll back to previous version/);
  await ui.handle('goal-restore', 'p');
  await assert.rejects(ui.handle('goal-rollback', 'p'), /Refresh/);
  assert.deepEqual(
    requests,
    ['open', 'rollback', 'restore'].map(action => ({
      path: '/api/goals/p/release',
      body: { workspace: 'personal', action, expectedVersion: 'ver_abc' }
    }))
  );
});

test('retired or invalid hosted releases cannot be opened, switched or updated', async () => {
  const { ui, view, receipt, requests } = hostedProject();
  for (const [status, label] of [
    ['superseded', /Superseded/],
    ['rolled-back', /Rolled back/],
    ['blocked', /Publication blocked/],
    ['publishing', /Publishing/]
  ]) {
    assert.match(view({ ...receipt, status }), label);
  }
  for (const change of [
    { status: 'superseded' },
    { status: 'rolled-back' },
    { status: 'blocked' },
    { status: 'publishing' },
    { url: 'https://evil.example' },
    { team: 'other' },
    { root: 'other' },
    { hash: 'old' },
    { versionId: null },
    { spaceId: null }
  ]) {
    assert.doesNotMatch(
      view({ ...receipt, ...change }),
      /Open hosted app|goal-rollback|goal-restore|Live on Spacefast/
    );
    await assert.rejects(ui.handle('goal-open', 'p'), /Refresh/);
  }
  assert.equal(requests.length, 0);
});

test('only current v2 hosted releases expose member controls and periodic health checks', async () => {
  const { ui, markup, receipt, view, requests } = hostedProject();
  assert.doesNotMatch(markup, /Manage members|Hosted app health/);
  await assert.rejects(ui.handle('goal-members', 'p'), /Refresh/);
  const checkedAt = new Date().toISOString();
  const v2 = { ...receipt, protocol: 2, checkedAt };
  const hosted = view(v2);
  assert.match(hosted, /Manage members/);
  assert.match(hosted, /1,024 records of up to 8 KiB.*24 KiB/);
  assert.match(hosted, /current state and all active and archived records/);
  assert.match(hosted, /Only the owner can access the three previous state snapshots/);
  assert.match(hosted, /Last checked/);
  assert.match(hosted, /automatically while open/);
  for (const [status, label] of [
    ['healthy', /Healthy/],
    ['degraded', /Degraded/],
    ['unavailable', /Unavailable/]
  ]) {
    const health = view({ ...v2, health: { status, checkedAt, failures: status === 'healthy' ? 0 : 2 } });
    assert.match(health, label);
    if (status !== 'healthy') assert.match(health, /2 failed checks/);
  }
  assert.doesNotMatch(view({ ...v2, status: 'superseded' }), /Manage members|Hosted app health/);
  await assert.rejects(ui.handle('goal-members', 'p'), /Refresh/);
  assert.equal(requests.length, 0);
});

const invitation = () => ({
  member: {
    id: 'm2',
    role: 'editor',
    name: 'Dee',
    status: 'invited',
    expiresAt: new Date(Date.now() + 600000).toISOString()
  },
  url: 'https://demo.space.fast/_peyton#' + 'a'.repeat(64)
});

async function membersDialog(answer = invitation) {
  const hosted = hostedProject(body => {
    if (body.action === 'members')
      return {
        members: [
          {
            id: 'm1',
            name: '<img onerror=alert(1)>',
            role: 'viewer',
            status: 'active',
            expiresAt: new Date().toISOString()
          }
        ],
        limit: 2
      };
    if (body.action === 'invite') return answer();
    return { ok: true };
  });
  const { ui, state, elements, receipt, view } = hosted;
  const form = { id: 'goal-member-form' };
  const field = {
    value: '',
    focus() {
      this.focused = true;
    },
    select() {
      this.selected = true;
    }
  };
  const result = { hidden: true };
  const root = {
    querySelector(selector) {
      return { '#goal-member-form': form, '#invite-result': result, '#invite-link': field }[selector];
    }
  };
  elements['#goal-members'] = root;
  view({ ...receipt, protocol: 2 });
  await ui.handle('goal-members', 'p');
  const invite = (role = 'editor') => ui.submit(form, { name: ' Dee ', role }, { ...state.dialog });
  return { ...hosted, invite, field, result, root };
}

test('membership requests carry the checked version and only the active read-only field receives the secret', async () => {
  const { ui, root, field, invite, state, requests, result } = await membersDialog();
  assert.match(root.innerHTML, /&lt;img onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(root.innerHTML, /<img /);
  assert.match(root.innerHTML, /one-use link valid for 10 minutes/);
  assert.match(root.innerHTML, /readonly autocomplete="off"/);
  await assert.rejects(invite('owner'), /viewer or editor/);
  await invite();
  assert.equal(result.hidden, false);
  assert.equal(field.value, invitation().url);
  assert.ok(field.focused && field.selected);
  assert.ok(!JSON.stringify({ state, markup: root.innerHTML, requests }).includes(invitation().url));
  assert.match(root.innerHTML, /All slots are in use/);
  await assert.rejects(ui.handle('goal-member-revoke', 'unlisted'), /Refresh/);
  await ui.handle('goal-member-revoke', 'm2');
  assert.equal(field.value, '');
  assert.equal(result.hidden, true);
  assert.doesNotMatch(root.innerHTML, /All slots are in use/);
  assert.deepEqual(
    requests,
    [
      { action: 'members' },
      { action: 'invite', name: 'Dee', role: 'editor' },
      { action: 'revoke', memberId: 'm2' }
    ].map(fields => ({
      path: '/api/goals/p/release',
      body: { workspace: 'personal', expectedVersion: 'ver_abc', ...fields }
    }))
  );
});

test('one-use links disappear on close, navigation, release change and after ten minutes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const leave of [
    ({ modal }) => modal.close(),
    ({ ui }) => ui.handle('view', 'projects'),
    ({ view, receipt }) => view({ ...receipt, protocol: 2, status: 'superseded' }),
    () => t.mock.timers.tick(600000)
  ]) {
    const fixture = await membersDialog();
    await fixture.invite();
    assert.equal(fixture.field.value, invitation().url);
    await leave(fixture);
    assert.equal(fixture.field.value, '');
    assert.equal(fixture.result.hidden, true);
  }
});

test('late or invalid invitation responses never populate fields or expose a link in errors', async () => {
  const delayed = Promise.withResolvers();
  const fixture = await membersDialog(() => delayed.promise);
  const pending = fixture.invite();
  fixture.modal.close();
  delayed.resolve(invitation());
  await pending;
  assert.equal(fixture.field.value, '');
  for (const answer of [
    () => ({ ...invitation(), url: invitation().url.replace('demo.space.fast', 'other.space.fast') }),
    () => ({ ...invitation(), url: invitation().url + '?debug' }),
    () => {
      throw Error(invitation().url);
    }
  ]) {
    const { invite, field } = await membersDialog(answer);
    await assert.rejects(invite(), error => !error.message.includes(invitation().url));
    assert.equal(field.value, '');
  }
});

test('Personal server builds have a self-hosted choice without a Spacefast target', async () => {
  const { ui, state, submit, requests, project, view } = setup();
  state.data.linuxHost = true;
  await ui.handle('goal-build', '');
  assert.match(state.dialog.markup, /value="self-hosted"/);
  assert.doesNotMatch(state.dialog.markup, /value="cloud"|value="persistent"/);
  await submit('', 'self-hosted');
  assert.equal(requests[0].body.product, 'self-hosted');
  assert.equal('cloudTeam' in requests[0].body, false);
  Object.assign(project, { goalSelfHosted: true, goalPersistent: true, goalApi: true, goalCloud: false });
  assert.match(view(null), /Self-hosted project/);
  assert.doesNotMatch(view(null), /Show in Finder|Open hosted app/);
});
