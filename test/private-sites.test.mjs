import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { createStore, id, now } from '../lib/store.mjs';
import { createProjectSites } from '../lib/server/project-sites.mjs';
import { createObjectives, checkObjectiveWorker } from '../lib/server/objectives.mjs';
import { initializeSite, openSite } from '../lib/hosted-app.mjs';
import { servePrivateSite } from '../lib/hosted-server.mjs';
import { suiteId } from '../lib/customer-outcome.mjs';
import { temporaryWorkspace } from './temporary-workspace.mjs';
import { restorePanel } from '../public/private-restore.js';

async function fixture(t, managed = false) {
  const { dir, cleanup } = await temporaryWorkspace(t, 'peyton-private-site-');
  const store = createStore(dir);
  cleanup.defer(() => store.close());
  const workspace = 'personal',
    projectId = id(),
    path = join(dir, 'source');
  const project = store.put('projects', {
    id: projectId,
    workspace,
    path,
    adoption: true,
    isolation: 'ticket',
    privateApp: managed
  });
  const app = { store, dataDir: dir, notifyUpdate: () => {}, hasActive: () => true };
  app.objectives = createObjectives(app);
  cleanup.defer(() => app.objectives.close());
  let broken,
    failure = 'javascript',
    offline = false;
  const start = (overrides = {}) => {
    const hosts = createProjectSites(app, {
      inspect: async release => {
        if (offline) throw Error('Chrome unavailable');
        return release.hash === broken ? failure : null;
      },
      ...overrides
    });
    cleanup.defer(() => hosts.close());
    return hosts;
  };
  const folder = join(dir, 'project-sites', projectId);
  await mkdir(join(dir, 'project-sites'), { mode: 0o700 });
  initializeSite(folder, 'https://' + projectId + '.invalid');
  // Managed private apps hold an exclusive SQLite lock. Use the actual
  // host's site for test writes instead of opening a competing connection.
  let site;
  if (!managed) {
    site = openSite(folder);
    cleanup.defer(() => site.close());
  }
  const key = 'project-site:' + projectId;
  const get = () => store.get('local_settings', key);
  store.put('local_settings', { id: key, projectId, workspace, path, stopped: false, updatedAt: now() });
  const publish = async (label, extra = {}, verifyUpgrade = undefined) => {
    const latest = { id: 'project-objective:' + id(), runId: id(), journey: 'abc', tree: id(), ...extra };
    const files = new Map([
      ['/index.html', { body: Buffer.from('<main>' + label + '</main>'), contentType: 'text/html' }]
    ]);
    const release = await site.publish(files, site.pointer(), latest, async () => {}, verifyUpgrade);
    assert.equal(typeof release, 'string');
    return { ...latest, release };
  };
  const ticket = store.newTicket(project, { title: 'Build a private app' });
  const track = latest => {
    const row = store.put('local_settings', {
      ...latest,
      workspace,
      projectId,
      status: 'delivered',
      autoRepair: true,
      signature: 'initial',
      ticketIds: [ticket.id],
      provider: 'codex',
      grantId: null,
      brief: 'Show overdue backups',
      expiresAt: new Date(Date.now() + 3600000).toISOString()
    });
    store.put('tickets', {
      ...ticket,
      objectiveId: latest.id,
      status: 'review',
      verified: { revision: ticket.revision, tree: latest.tree },
      workCopy: { status: 'active' }
    });
    return row;
  };
  const hosts = managed
    ? start({
        listen: current => {
          site = current;
          return servePrivateSite(current);
        }
      })
    : start();
  const command = (action = 'check', patch = {}) =>
    hosts.control(projectId, { action, workspace, updatedAt: get().updatedAt, ...patch });
  if (managed) await command();
  return {
    app,
    project,
    folder,
    start,
    hosts,
    get site() {
      return site;
    },
    store,
    get,
    publish,
    track,
    command,
    breakRelease: (value, reason = 'javascript') => {
      failure = reason;
      broken = value;
    },
    offline: value => {
      offline = value;
    }
  };
}

test('private verification retries three times, then leaves a hold with no promised retry', async t => {
  const { app, store, track } = await fixture(t);
  const goal = track({ id: 'project-objective:' + id(), runId: id(), tree: id(), journey: 'abc' });
  store.put('local_settings', { ...goal, status: 'building' });
  store.put('runs', {
    id: goal.runId,
    projectId: goal.projectId,
    workspace: goal.workspace,
    status: 'succeeded',
    imported: true,
    automaticPlan: { objectiveId: goal.id },
    importedTicketIds: goal.ticketIds
  });
  app.hasActive = () => false;
  app.queue = { preferences: () => ({ paused: false }) };
  let attempts = 0;
  // Inject the same failure as an unavailable compatibility check when
  // the dispatcher enters verification for the reviewed tickets.
  Object.defineProperty(app, 'settings', {
    get() {
      attempts++;
      throw Object.assign(Error('Peyton will recheck the update against the latest saved data.'), {
        status: 409,
        retryDeployment: true
      });
    }
  });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const dispatch = async () => {
    app.objectives.kick();
    t.mock.timers.tick(750);
    await new Promise(resolve => setImmediate(resolve));
    return store.get('local_settings', goal.id);
  };
  for (let retry = 1; retry <= 3; retry++) {
    const waiting = await dispatch();
    assert.equal(waiting.status, 'building');
    assert.equal(waiting.deliveryAttempts, retry);
    assert.equal(Date.parse(waiting.retryAt), Date.now() + retry * 30000);
    assert.match(waiting.reason, /will check again without rebuilding/);
    await dispatch();
    assert.equal(attempts, retry);
    t.mock.timers.tick(Date.parse(waiting.retryAt) - Date.now());
  }
  const held = await dispatch();
  assert.equal(held.status, 'held');
  assert.equal(held.deliveryAttempts, 3);
  assert.equal(held.retryAt, null);
  assert.match(held.reason, /after three retries.*on hold.*no further check is scheduled/i);
  assert.doesNotMatch(held.reason, /will recheck/i);
  t.mock.timers.tick(600000);
  assert.deepEqual(await dispatch(), held);
  assert.equal(attempts, 4);
});

test('private deployment restores the healthy predecessor, retains data and queues just one bounded repair', async t => {
  const f = await fixture(t);
  const { site, command, get, store } = f;
  const first = await f.publish('ok');
  await assert.rejects(command('check', { workspace: 'work' }), { status: 409 });
  await assert.rejects(command('stop', { updatedAt: 'stale' }), { status: 409 });
  assert.equal((await command()).status, 'healthy');
  const { code } = await site.admin('session', {});
  const headers = { origin: site.origin, 'Content-Type': 'application/json' };
  const unlock = await site
    .current()
    .handle(new Request(site.origin + '/api/unlock', { method: 'POST', headers, body: JSON.stringify({ code }) }));
  const cookie = unlock.headers.get('set-cookie').split(';')[0];
  const record = 'records/notes/sample';
  const put = await site.current().handle(
    new Request(site.origin + '/api/' + record, {
      method: 'PUT',
      headers: { ...headers, cookie },
      body: JSON.stringify({ revision: 0, data: { status: 'retained' } })
    })
  );
  assert.equal(put.status, 200);
  const latest = await f.publish('unhealthy');
  const source = f.track(latest);
  const acceptedAt = now();
  store.put('local_settings', { ...source, acceptedAt });
  f.breakRelease(latest.release);
  f.offline(true);
  assert.equal((await command()).status, 'unavailable');
  f.offline(false);
  assert.equal((await command()).status, 'suspect');
  assert.equal(get().active, latest.release);
  assert.equal(store.get('local_settings', latest.id).status, 'delivered');
  assert.equal((await command()).status, 'rolled_back');
  assert.equal(get().active, first.release);
  const prior = store.get('local_settings', latest.id);
  assert.equal(prior.status, 'withdrawn');
  assert.equal(prior.acceptedAt, acceptedAt);
  const repair = store.get('local_settings', prior.repairId);
  assert.equal(repair.repairOf, source.id);
  assert.equal(repair.autoRepair, undefined);
  assert.equal(repair.expiresAt, source.expiresAt);
  assert.equal(repair.status, 'queued');
  assert.equal(repair.repairTree, source.tree);
  assert.equal(repair.failedRelease, source.release);
  assert.doesNotMatch(JSON.stringify(repair), /retained/);
  assert.equal((await command()).status, 'healthy');
  assert.equal(store.all('local_settings').length, 3);
  await command('stop');
  await assert.rejects(command('check'), { status: 409 });
  await f.hosts.monitor();
  assert.equal(get().stopped, true);
  assert.equal((await command('start')).status, 'healthy');
  await f.hosts.close();
  const restarted = f.start();
  await restarted.monitor();
  assert.equal(get().active, first.release);
  assert.equal((await site.admin(record)).data.status, 'retained');
  assert.equal(store.all('local_settings').length, 3);
});

async function rolledBackPrivateApp(t) {
  const f = await fixture(t, true);
  const { get, command, site } = f;
  const first = await f.publish('working');
  await command();
  const { code } = await site.admin('session', {});
  const headers = { origin: site.origin, 'Content-Type': 'application/json' };
  const unlock = await site.current().handle(
    new Request(site.origin + '/api/unlock', {
      method: 'POST',
      headers,
      body: JSON.stringify({ code })
    })
  );
  const cookie = unlock.headers.get('set-cookie').split(';')[0];
  const save = async (revision, items) => {
    const response = await site.current().handle(
      new Request(site.origin + '/api/state', {
        method: 'PUT',
        headers: { ...headers, cookie },
        body: JSON.stringify({ revision, data: { items } })
      })
    );
    assert.equal(response.status, 200);
  };
  await save(0, ['Saved before update']);
  const second = await f.publish('broken', {}, async () => () => {});
  f.track(second);
  const original = site.recoveryPoint().id;
  await save(1, []);
  f.breakRelease(second.release);
  assert.equal((await command()).status, 'suspect');
  assert.equal((await command()).status, 'rolled_back');
  assert.equal(site.current().hash, first.release);
  assert.deepEqual((await site.admin('state')).data.items, []);
  const point = get().restorePoint;
  assert.ok(point?.dataOnly);
  return { f, first, second, original, point };
}

test('after automatic rollback the owner can recover and undo saves without reactivating the failed release', async t => {
  const { f, first, second, original, point } = await rolledBackPrivateApp(t);
  const { get, command, site } = f;
  assert.notEqual(point.id, original);
  assert.match(String(restorePanel(get())), /Restore saved data/);
  assert.equal(restorePanel({ ...get(), previous: 'unrelated' }), '');
  const restore = restoreId => command('restore', { restoreId });
  await assert.rejects(restore(original), { status: 409 });
  assert.throws(() => site.restorePrivate(original), /changed/);
  await assert.rejects(command('restore', { restoreId: point.id, workspace: 'work' }), { status: 409 });
  assert.equal((await restore(point.id)).restored, first.release);
  assert.deepEqual(await site.admin('state'), { revision: 3, data: { items: ['Saved before update'] } });
  assert.equal(site.current().hash, first.release);
  assert.equal(get().previous, second.release);
  assert.equal(get().restorePoint.undo, true);
  assert.match(String(restorePanel(get())), /Undo data restore/);
  await assert.rejects(restore(point.id), { status: 409 });
  await command('stop');
  await command('start');
  assert.equal((await restore(get().restorePoint.id)).restored, first.release);
  assert.deepEqual(await f.site.admin('state'), { revision: 4, data: { items: [] } });
  assert.equal(f.site.current().hash, first.release);
  assert.equal(f.site.protection().failed, second.release);
  assert.equal(get().rolledBack, true);
  assert.deepEqual(
    get().restoreHistory.map(e => [e.from, e.release, e.dataOnly, e.undo]),
    [
      [first.release, first.release, true, false],
      [first.release, first.release, true, true]
    ]
  );
  assert.doesNotMatch(JSON.stringify(get()), /Saved before update/);
  await assert.rejects(f.publish('broken'), /Recovery held/);
});

test('a staged repair cannot hide rollback saves, activate on restore or reuse an earlier check', async t => {
  const { f, first, second, point } = await rolledBackPrivateApp(t);
  const { get, command, site } = f;
  const latest = { id: id(), tree: id(), journey: 'abc' };
  const stage = (label, verify = async () => {}) =>
    site.publish(
      new Map([['/index.html', { body: Buffer.from(label), contentType: 'text/html' }]]),
      site.pointer(),
      latest,
      verify,
      async () => () => {}
    );
  assert.deepEqual(await stage('repair one'), { staged: true });
  assert.equal(site.protection().candidate.state, 'pending');
  assert.deepEqual(site.recoveryPoint(), point);
  f.breakRelease(site.protection().candidate.release);
  await command();
  const held = site.protection().candidate;
  assert.equal(held.state, 'held');
  assert.deepEqual(get().restorePoint, point);
  assert.match(String(restorePanel(get())), /Restore saved data/);
  assert.equal((await command('restore', { restoreId: point.id })).restored, first.release);
  assert.deepEqual(site.protection().candidate, held);
  assert.deepEqual(await stage('repair one'), { held: true });
  assert.deepEqual(await site.admin('state'), { revision: 3, data: { items: ['Saved before update'] } });
  assert.equal(site.protection().failed, second.release);
  assert.equal(site.current().hash, first.release);

  assert.deepEqual(await stage('repair two'), { staged: true });
  await command();
  const prior = site.protection();
  const expected = site.pointer();
  assert.equal(prior.candidate.state, 'passed');
  assert.match(String(restorePanel(get())), /Undo data restore/);
  const undo = get().restorePoint.id;
  await assert.rejects(command('restore', { restoreId: point.id }), { status: 409 });
  await assert.rejects(
    stage('repair two', async () => {
      if (site.pointer().generation !== expected.generation) return;
      site.restorePrivate(undo);
    }),
    /Deployment changed/
  );
  assert.equal(site.recordHealth(expected, prior, prior), false);
  const pending = site.protection().candidate;
  assert.equal(pending.release, prior.candidate.release);
  assert.equal(pending.state, 'pending');
  assert.equal(pending.checkedAt, undefined);
  assert.deepEqual(await stage('repair two'), { staged: true });
  assert.equal(site.current().hash, first.release);
  assert.equal(site.protection().failed, second.release);
  assert.deepEqual(await site.admin('state'), { revision: 4, data: { items: [] } });
  await command();
  assert.equal(site.protection().candidate.state, 'passed');
  assert.doesNotMatch(JSON.stringify(get()), /Saved before update/);
});

test('private sites never replace missing storage and a failed reconnect is throttled', async t => {
  const f = await fixture(t);
  await rename(f.folder, f.folder + '-missing');
  await f.hosts.monitor();
  const row = f.get();
  assert.equal(row.status, 'unavailable');
  await f.hosts.monitor();
  assert.deepEqual(f.get(), row);
  await rename(f.folder + '-missing', f.folder);
});

test('a vanished private socket is replaced and rechecked immediately without changing the app or starting code repair', async t => {
  const f = await fixture(t);
  await f.hosts.close();
  const released = await f.publish('healthy', { outcomeDigest: 'example' });
  f.track(released);
  f.store.put('local_settings', {
    ...f.get(),
    outcomeWatch: {
      release: released.release,
      objective: released.id,
      digest: released.outcomeDigest,
      passed: 2,
      missed: 0,
      streak: 2
    }
  });
  let probes = 0;
  const listeners = [];
  const hosts = f.start({
    listen: async site => {
      const listener = await servePrivateSite(site);
      listeners.push(listener);
      return listener;
    },
    inspect: async () => {
      probes++;
      return null;
    }
  });
  await hosts.monitor();
  assert.equal(f.get().status, 'healthy');
  const before = f.site.pointer();
  assert.equal(f.get().outcomeWatch.streak, 3);
  await unlink(listeners[0].path);
  assert.equal(listeners[0].server.listening, true);
  assert.equal(listeners[0].connected(), false);
  await Promise.all([hosts.monitor(), hosts.monitor()]);
  assert.equal(listeners.length, 2);
  assert.equal(probes, 2);
  assert.equal(listeners[0].server.listening, false);
  assert.equal(listeners[1].connected(), true);
  assert.notEqual(listeners[0].path, listeners[1].path);
  assert.deepEqual(f.site.pointer(), before);
  assert.equal(f.get().status, 'healthy');
  assert.equal(f.get().healthHistory.at(-1).recovery, 'reconnected');
  assert.equal(f.get().healthHistory.at(-1).release, released.release);
  assert.ok(f.get().outcomeWatch.streak < 2);
  assert.doesNotMatch(JSON.stringify(f.get()), /peyton-web-/);
  assert.equal(f.store.get('local_settings', released.id).repairId, undefined);
  await hosts.control(f.project.id, { action: 'stop', workspace: 'personal', updatedAt: f.get().updatedAt });
  await hosts.monitor();
  assert.equal(listeners.length, 2);
  assert.equal(listeners[1].server.listening, false);
});

test('rollback replays the prior independent suite and repaired releases require their own exact saved checks', async t => {
  const f = await fixture(t);
  const { site } = f;
  await f.hosts.close();
  const task = value => ({
    task: 'Check the total',
    steps: [
      { action: 'click', testId: 'calculate', value: '' },
      { action: 'text', testId: 'total', value }
    ]
  });
  const suite = value => ({
    journeySource: 'shared',
    outcome: task(value),
    additional: [task('zero')],
    outcomeDigest: suiteId([task(value), task('zero')])
  });
  const calls = [];
  let badFallback = false;
  const inspect = async (release, checks) => {
    calls.push([release.hash, checks.outcomeDigest]);
    assert.equal(checks.release, release.hash);
    if (
      checks.outcomeDigest === suite('bad').outcomeDigest ||
      (badFallback && checks.outcomeDigest === suite('old').outcomeDigest)
    )
      return 'customer:mobile:2';
    return null;
  };
  let hosts = f.start({ inspect });
  const check = () =>
    hosts.control(f.project.id, { action: 'check', workspace: 'personal', updatedAt: f.get().updatedAt });
  const good = await f.publish('old', suite('old'));
  await check();
  const broken = await f.publish('new', suite('bad'));
  f.track(broken);
  assert.equal((await check()).status, 'suspect');
  badFallback = true;
  assert.equal((await check()).status, 'blocked');
  assert.equal(site.pointer().active, broken.release);
  assert.deepEqual(calls.at(-1), [good.release, good.outcomeDigest]);
  badFallback = false;
  await hosts.close();
  hosts = f.start({ inspect });
  assert.equal((await check()).status, 'rolled_back');
  assert.equal(site.pointer().active, good.release);
  const fixed = { id: id(), tree: id(), journey: 'abc', ...suite('fixed') };
  const files = new Map([['/index.html', { body: Buffer.from('corrected'), contentType: 'text/html' }]]);
  const stage = candidate => site.publish(files, site.pointer(), candidate, async () => {});
  assert.deepEqual(await stage(fixed), { staged: true });
  assert.equal((await check()).status, 'healthy');
  const hash = site.protection().candidate.release;
  assert.deepEqual(calls.slice(-2), [
    [good.release, good.outcomeDigest],
    [hash, fixed.outcomeDigest]
  ]);
  assert.equal(site.protection().candidate.state, 'passed');
  assert.deepEqual(await stage({ ...fixed, ...suite('bad') }), { staged: true });
  await check();
  assert.equal(site.protection().candidate.state, 'held');
  assert.deepEqual(await stage({ ...fixed, ...suite('bad') }), { held: true });
  assert.equal(site.pointer().active, good.release);
  assert.deepEqual(await stage(fixed), { staged: true });
  await check();
  assert.equal(await stage(structuredClone(fixed)), hash);
  assert.equal(site.pointer().active, hash);
  const prior = JSON.parse(site.pointer().tracking).previousChecks;
  assert.equal(prior.outcomeDigest, good.outcomeDigest);
  assert.equal(prior.previousChecks, undefined);
  assert.equal((await check()).proved, null);
  assert.equal((await check()).proved, hash);
  assert.deepEqual(calls.at(-1), [hash, fixed.outcomeDigest]);
});

test('repair needs prior permission, a current verified ticket and an unchanged deployment', async t => {
  const f = await fixture(t);
  const latest = { id: 'project-objective:' + id(), tree: 'verified', release: 'failed', runId: id(), journey: 'abc' };
  const source = f.track(latest);
  const site = { ...f.get(), objectiveId: source.id, release: latest.release };
  for (const patch of [
    { autoRepair: false },
    { repairOf: id() },
    { expiresAt: 'invalid' },
    { expiresAt: new Date(0).toISOString() },
    { runId: id() }
  ]) {
    f.store.put('local_settings', { ...source, ...patch });
    f.app.objectives.incident(site, latest, 'javascript');
    assert.equal(f.store.all('local_settings').length, 2);
  }
  f.store.put('local_settings', source);
  f.app.objectives.incident(site, latest, 'probe');
  f.app.objectives.incident(site, { ...latest, tree: 'changed' }, 'javascript');
  assert.equal(f.store.all('local_settings').length, 2);
  f.app.objectives.incident(site, latest, 'javascript');
  const repairId = f.store.get('local_settings', source.id).repairId;
  const ticket = { id: id(), objectiveId: repairId, objectiveGrant: null };
  f.store.put('local_settings', {
    ...f.store.get('local_settings', repairId),
    ticketIds: [ticket.id],
    status: 'building'
  });
  for (const change of [{ stopped: true }, { release: 'other' }]) {
    f.store.put('local_settings', { ...site, ...change });
    assert.throws(() => checkObjectiveWorker(f.app, f.project, ticket, 'codex', null), /spending agreement changed/);
  }
});

test('scope and build prompts delegate private browser checks to the host without claiming results', async () => {
  const { buildPrompt } = await import('../lib/workers.mjs');
  const { goalTestProfile } = await import('../lib/verification.mjs');
  const project = { name: 'Synthetic', testProfile: goalTestProfile('node') };
  const plan = { type: 'scope', brief: 'Build the app', project, history: [] };
  assert.match(buildPrompt({ ...plan, deploymentGoal: true }), /Do not assign running Chrome/);
  const build = {
    ...plan,
    type: 'execute',
    phase: { name: 'Build' },
    allowEdits: true,
    ticket: { title: 'Build calculator', requirements: 'Calculate', acceptance: 'Correct value' }
  };
  const prompt = buildPrompt({ ...build, ticket: { ...build.ticket, objectiveJourney: 'generate' } });
  assert.match(prompt, /leave browser verification to Peyton/);
  assert.match(prompt, /Deliver the working web app and root peyton.browser.json/);
  assert.match(
    buildPrompt({ ...plan, deploymentGoal: true, generateJourney: true }),
    /Include the first peyton.browser.json/
  );
  for (const adopted of [
    buildPrompt({ ...plan, deploymentGoal: true }),
    buildPrompt({ ...build, ticket: { ...build.ticket, objectiveJourney: 'a'.repeat(64) } })
  ]) {
    assert.match(adopted, /Do not read, create or change peyton.browser.json/);
    assert.doesNotMatch(adopted, /Deliver the working web app and root/);
  }
  const inherited = buildPrompt({
    ...build,
    project: { ...project, privateApp: true },
    ticket: { ...build.ticket, objectiveJourney: 'generate', workCopy: { status: 'active' } }
  });
  assert.match(inherited, /Do not read, create or change peyton.browser.json/);
  assert.match(inherited, /test\/peyton-feedback.steps.json/);
  assert.doesNotMatch(inherited, /Deliver the working web app and root/);
  assert.match(prompt, /"browser":true/);
  assert.match(buildPrompt(build), /"browser":false/);
  assert.doesNotMatch(buildPrompt(plan), /PRIVATE APP/);
});

test('two matching steps trigger one repair only on new grants, even after restart', async t => {
  const f = await fixture(t);
  const old = await f.publish('working');
  await f.command();
  const next = await f.publish('regression');
  const source = f.track(next);
  f.breakRelease(next.release, 'journey:desktop:2');
  await f.command();
  assert.equal(Date.parse(f.get().nextCheckAt) - Date.parse(f.get().checkedAt), 15000);
  f.breakRelease(next.release, 'journey:mobile:3');
  assert.equal((await f.command()).status, 'suspect');
  const updated = { ...source, journeyRepair: true };
  f.app.objectives.incident(f.get(), next, 'journey:mobile:3');
  assert.equal(f.store.get('local_settings', source.id).repairId, undefined);
  f.store.put('local_settings', updated);
  f.app.objectives.incident(f.get(), next, 'journey:mobile:3 private-data');
  assert.equal(f.store.get('local_settings', source.id).repairId, undefined);
  await f.hosts.close();
  const restarted = f.start();
  await restarted.monitor();
  assert.equal(f.get().status, 'rolled_back');
  assert.equal(f.get().active, old.release);
  const repair = f.store.get('local_settings', f.store.get('local_settings', source.id).repairId);
  assert.match(repair.brief, /mobile interaction failing at step 3/);
  assert.equal(repair.expiresAt, source.expiresAt);
  assert.deepEqual(
    f.get().healthHistory.map(x => x.status),
    ['healthy', 'suspect', 'suspect', 'rolled_back']
  );
  await restarted.monitor();
  assert.equal(f.store.all('local_settings').length, 3);
});

test('probe outages back off without authorizing repair and recover when storage returns', async t => {
  const f = await fixture(t);
  const release = await f.publish('restored');
  f.track(release);
  f.offline(true);
  await f.hosts.monitor();
  const due = () => f.store.put('local_settings', { ...f.get(), nextCheckAt: new Date(0).toISOString() });
  for (const delay of [30, 60, 120, 240, 300, 300]) {
    due();
    await f.hosts.monitor();
    assert.equal(Date.parse(f.get().nextCheckAt) - Date.parse(f.get().checkedAt), delay * 1000);
  }
  f.offline(false);
  due();
  await f.hosts.monitor();
  assert.equal(f.get().status, 'healthy');
  assert.equal(f.get().unavailableCount, 0);
  assert.deepEqual(
    f.get().healthHistory.map(x => x.status),
    ['unavailable', 'healthy']
  );
  assert.equal(f.store.get('local_settings', release.id).repairId, undefined);
});

test('one sweep checks every due project with at most two concurrent inspections', async t => {
  const f = await fixture(t);
  await f.hosts.close();
  await f.publish('first');
  for (let i = 0; i < 4; i++) {
    const projectId = id(),
      folder = join(f.app.dataDir, 'project-sites', projectId);
    f.store.put('projects', { ...f.project, id: projectId });
    f.store.put('local_settings', { ...f.get(), id: 'project-site:' + projectId, projectId });
    initializeSite(folder, 'https://' + projectId + '.invalid');
    const site = openSite(folder);
    try {
      await site.publish(
        new Map([['/index.html', { body: Buffer.from('app ' + i), contentType: 'text/html' }]]),
        site.pointer(),
        { id: 'sample' },
        async () => {}
      );
    } finally {
      await site.close();
    }
  }
  let active = 0,
    peak = 0,
    total = 0;
  let release;
  const barrier = new Promise(resolve => {
    release = resolve;
  });
  const hosts = createProjectSites(f.app, {
    inspect: async () => {
      total++;
      peak = Math.max(peak, ++active);
      if (active === 2) release();
      if (total === 1) await Promise.race([barrier, new Promise(resolve => setTimeout(resolve, 3000).unref())]);
      active--;
      return null;
    }
  });
  try {
    await Promise.all([hosts.monitor(), hosts.monitor()]);
    assert.equal(total, 5);
    assert.equal(peak, 2);
    assert.ok(f.store.all('local_settings').every(x => x.status === 'healthy'));
  } finally {
    await hosts.close();
  }
});

test('repeated customer failures roll back and retain the original independent task on one repair', async t => {
  const { outcomeId } = await import('../lib/customer-outcome.mjs');
  const f = await fixture(t);
  const old = await f.publish('working');
  await f.command();
  const outcome = {
    task: 'Estimate',
    steps: [
      { action: 'click', testId: 'calculate', value: '' },
      { action: 'text', testId: 'days', value: '12 days' }
    ]
  };
  const next = await f.publish('broken', { outcome, outcomeDigest: outcomeId(outcome) });
  const source = f.track(next);
  f.store.put('local_settings', { ...source, journeyRepair: true, product: { outcome, ideas: [] } });
  f.breakRelease(next.release, 'customer:mobile:2');
  assert.equal((await f.command()).status, 'suspect');
  assert.equal(f.store.get('local_settings', source.id).repairId, undefined);
  assert.equal((await f.command()).status, 'rolled_back');
  assert.equal(f.get().active, old.release);
  const repair = f.store.get('local_settings', f.store.get('local_settings', source.id).repairId);
  assert.deepEqual(repair.product.outcome, outcome);
  assert.equal(repair.expiresAt, source.expiresAt);
  assert.equal(repair.productSource, source.id);
  f.app.objectives.incident(f.get(), next, 'customer:mobile:2');
  assert.equal(f.store.all('local_settings').length, 3);
});

test('one repair preserves the full suite when the fourth example fails', async t => {
  const { customerTasks } = await import('../lib/customer-outcome.mjs');
  const f = await fixture(t);
  const tasks = ['Notice', 'Later', 'Original', 'Earlier warning'].map((task, i) => ({
    task,
    steps: [
      { action: 'click', testId: 'control' + i, value: '' },
      { action: 'text', testId: 'message', value: task }
    ]
  }));
  const next = await f.publish('feedback', {
    outcome: tasks[0],
    additional: tasks.slice(1),
    outcomeDigest: suiteId(tasks)
  });
  const source = f.track(next);
  f.store.put('local_settings', {
    ...source,
    journeyRepair: true,
    product: { outcome: tasks[0], alternative: tasks[1], ideas: [] },
    retainedOutcomes: tasks.slice(2)
  });
  await f.command();
  for (const bad of ['customer:mobile:2:5', 'customer:mobile:2:04', 'customer:mobile:3:4', 'customer:mobile:2:1']) {
    f.app.objectives.incident(f.get(), next, bad);
    assert.equal(f.store.get('local_settings', source.id).repairId, undefined);
  }
  f.breakRelease(next.release, 'customer:mobile:2:4');
  assert.equal((await f.command()).status, 'suspect');
  assert.equal((await f.command()).status, 'blocked');
  const repairId = f.store.get('local_settings', source.id).repairId;
  assert.ok(repairId);
  const repair = f.store.get('local_settings', repairId);
  assert.deepEqual(customerTasks(repair), tasks);
  assert.equal(repair.productSource, source.id);
  assert.match(repair.brief, /customer task 4/);
});

test('weekly ownership permits one fresh repair after the original window only while active', async t => {
  const f = await fixture(t);
  const latest = await f.publish('weekly release');
  const source = f.track(latest);
  const weeklySince = new Date(Date.now() - 28 * 86400000).toISOString();
  const expired = {
    ...source,
    expiresAt: new Date(Date.now() - 21 * 86400000).toISOString(),
    verifiedAt: weeklySince,
    product: { alternative: { task: 'Check saved value' } }
  };
  f.store.put('projects', { ...f.project, privateApp: true });
  const site = { ...f.get(), objectiveId: source.id, release: source.release };
  for (const ownership of [undefined, { remaining: 1 }, { weeklySince, stoppedAt: now() }]) {
    f.store.put('local_settings', { ...expired, ownership });
    f.app.objectives.incident(site, latest, 'javascript');
    assert.equal(f.store.get('local_settings', source.id).repairId, undefined);
  }
  f.store.put('local_settings', { ...expired, ownership: { weeklySince } });
  f.app.objectives.incident(site, latest, 'javascript');
  const repair = f.store.get('local_settings', f.store.get('local_settings', source.id).repairId);
  assert.equal(repair.repairOf, source.id);
  assert.equal(repair.ownership.weeklySince, weeklySince);
  assert.ok(Date.parse(repair.expiresAt) > Date.now());
  assert.ok(Date.parse(repair.expiresAt) <= Date.now() + 7 * 86400000);
  f.app.objectives.incident(site, latest, 'javascript');
  assert.equal(f.store.all('local_settings').filter(s => s.repairOf).length, 1);
});

test('feedback joins an in-flight health check and never continues on a different or stopped release', async t => {
  const f = await fixture(t);
  const target = f.track(await f.publish('available'));
  await f.command();
  await f.hosts.close();
  const started = Promise.withResolvers(),
    resume = Promise.withResolvers();
  let inspections = 0;
  const hosts = f.start({
    inspect: async () => {
      inspections++;
      started.resolve();
      await resume.promise;
      return null;
    }
  });
  const current = f.get();
  const expired = { ...current, nextCheckAt: new Date(0).toISOString() };
  f.store.put('local_settings', expired);
  const checking = hosts.monitor();
  await started.promise;
  try {
    let settled = false;
    const pending = hosts.refreshFeedback(expired).then(() => {
      settled = true;
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false);
    resume.resolve();
    await Promise.all([pending, checking]);
    assert.ok(Date.parse(f.get().nextCheckAt) > Date.now());
    assert.equal(f.get().active, target.release);
    assert.equal(inspections, 1);
    for (const patch of [{ active: 'older' }, { objectiveId: 'previous' }, { workspace: 'work' }, { path: 'other' }])
      await assert.rejects(hosts.refreshFeedback({ ...expired, ...patch }), { status: 409 });
    await hosts.control(f.project.id, { action: 'stop', updatedAt: f.get().updatedAt, workspace: f.project.workspace });
    await assert.rejects(hosts.refreshFeedback(expired), { status: 409 });
    assert.equal(inspections, 1);
  } finally {
    resume.resolve();
    await checking;
  }
});

async function repairedPrivateApp(t) {
  const { f, first, second, point } = await rolledBackPrivateApp(t);
  const { site, command, get } = f;
  const latest = { id: 'project-objective:' + id(), runId: id(), tree: id(), journey: 'abc' };
  const publish = () =>
    site.publish(
      new Map([['/index.html', { body: Buffer.from('working repair'), contentType: 'text/html' }]]),
      site.pointer(),
      latest,
      async () => {},
      async () => () => {}
    );
  assert.deepEqual(await publish(), { staged: true });
  await command();
  assert.equal(site.protection().candidate.state, 'passed');
  const repair = await publish();
  assert.equal(typeof repair, 'string');
  f.track({ ...latest, release: repair });
  await command();
  await command();
  assert.equal(get().status, 'healthy');
  const extra = get().restorePoint;
  assert.ok(extra.retained && extra.dataOnly);
  assert.equal(extra.failed, second.release);
  assert.equal(extra.at, point.at);
  assert.equal(extra.release, repair);
  assert.equal(extra.alternate.release, first.release);
  assert.equal(extra.alternate.replacement, repair);
  assert.equal(get().restoreHistory.filter(event => event.retained).length, 1);
  return { f, first, second, repair, extra, prior: point };
}

test('a successful automatic repair preserves a separate reversible copy of the pre-failure saves', async t => {
  const { f, first, second, repair, extra, prior } = await repairedPrivateApp(t);
  const { get, command } = f;
  const restore = restoreId => command('restore', { restoreId });
  const panel = String(restorePanel(get()));
  assert.match(panel, /Recover saves from before the failed update/);
  assert.match(panel, /Restore app and saved data/);
  assert.match(panel, /name="confirmDismiss" value="yes" required/);
  assert.doesNotMatch(panel, /Saved before update/);
  await assert.rejects(restore(prior.id), { status: 409 });
  await command('stop');
  await command('start');
  assert.deepEqual(get().restorePoint, extra);
  assert.equal((await restore(extra.id)).restored, repair);
  assert.deepEqual(await f.site.admin('state'), { revision: 3, data: { items: ['Saved before update'] } });
  assert.equal(f.site.current().hash, repair);
  assert.equal(get().previous, first.release);
  assert.ok(f.site.protection().quarantine.includes(second.release));
  assert.match(String(restorePanel(get())), /Undo restore from the extra copy/);
  await assert.rejects(restore(extra.id), { status: 409 });
  await assert.rejects(restore(extra.alternate.id), { status: 409 });
  assert.equal((await restore(get().restorePoint.id)).restored, repair);
  assert.deepEqual(await f.site.admin('state'), { revision: 4, data: { items: [] } });
  assert.equal((await restore(get().restorePoint.alternate.id)).restored, first.release);
  assert.equal(get().objectiveId, first.id);
  assert.equal(get().restorePoint.undo, true);
  assert.equal(get().restorePoint.alternate.retained, true);
  assert.equal((await restore(get().restorePoint.id)).restored, repair);
  assert.equal(get().restorePoint.retained, true);
  assert.doesNotMatch(JSON.stringify(get()), /Saved before update/);
});

test('the owner can explicitly dismiss just the extra point, with the current project, Space and receipt', async t => {
  const { f, repair, extra } = await repairedPrivateApp(t);
  const { command, get } = f;
  const dismiss = (options = {}) =>
    command('dismissRecovery', { restoreId: extra.id, confirmDismiss: 'yes', ...options });
  for (const change of [
    { workspace: 'work' },
    { updatedAt: 'stale' },
    { restoreId: extra.alternate.id },
    { confirmDismiss: '' }
  ])
    await assert.rejects(dismiss(change), { status: 409 });
  assert.deepEqual(get().restorePoint, extra);
  const next = await f.publish('newer', {}, async () => () => {});
  f.track(next);
  await command();
  const current = get().restorePoint;
  assert.equal(current.release, repair);
  assert.equal(current.alternate.retained, true);
  await assert.rejects(dismiss(), { status: 409 });
  const before = await f.site.admin('state');
  assert.deepEqual(await dismiss({ restoreId: current.alternate.id }), { dismissed: true });
  assert.equal(get().restorePoint.alternate, undefined);
  assert.equal(get().restorePoint.id, current.id);
  assert.equal(get().restoreHistory.at(-1).dismissed, true);
  assert.equal(f.site.current().hash, next.release);
  assert.deepEqual(await f.site.admin('state'), before);
  await command('stop');
  await command('start');
  assert.equal(get().restorePoint.alternate, undefined);
  await assert.rejects(command('restore', { restoreId: current.alternate.id }), { status: 409 });
  assert.equal((await command('restore', { restoreId: current.id })).restored, repair);
});
