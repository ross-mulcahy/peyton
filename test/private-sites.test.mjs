import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { createStore, id, now } from '../lib/store.mjs';
import { createProjectSites } from '../lib/server/project-sites.mjs';
import { createObjectives, checkObjectiveWorker } from '../lib/server/objectives.mjs';
import { initializeSite, openSite } from '../lib/hosted-app.mjs';
import { temporaryWorkspace } from './temporary-workspace.mjs';

async function fixture(t) {
  const { dir, cleanup } = await temporaryWorkspace(t, 'peyton-private-site-');
  const store = createStore(dir);
  cleanup.defer(() => store.close());
  const workspace = 'personal',
    projectId = id(),
    path = join(dir, 'source');
  const project = store.put('projects', { id: projectId, workspace, path, adoption: true, isolation: 'ticket' });
  const app = { store, dataDir: dir, notifyUpdate: () => {}, hasActive: () => true };
  app.objectives = createObjectives(app);
  cleanup.defer(() => app.objectives.close());
  let broken,
    failure = 'javascript',
    offline = false;
  const start = () => {
    const hosts = createProjectSites(app, {
      inspect: async release => {
        if (offline) throw Error('Chrome unavailable');
        return release.hash === broken ? failure : null;
      }
    });
    cleanup.defer(() => hosts.close());
    return hosts;
  };
  const folder = join(dir, 'project-sites', projectId);
  await mkdir(join(dir, 'project-sites'), { mode: 0o700 });
  initializeSite(folder, 'https://' + projectId + '.invalid');
  const site = openSite(folder);
  cleanup.defer(() => site.close());
  const key = 'project-site:' + projectId;
  const get = () => store.get('local_settings', key);
  store.put('local_settings', { id: key, projectId, workspace, path, stopped: false, updatedAt: now() });
  const publish = async (label, extra = {}) => {
    const latest = { id: 'project-objective:' + id(), runId: id(), journey: 'abc', tree: id(), ...extra };
    const files = new Map([
      ['/index.html', { body: Buffer.from('<main>' + label + '</main>'), contentType: 'text/html' }]
    ]);
    const release = await site.publish(files, site.pointer(), latest, async () => {});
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
  const hosts = start();
  const command = (action = 'check', patch = {}) =>
    hosts.control(projectId, { action, workspace, updatedAt: get().updatedAt, ...patch });
  return {
    app,
    project,
    folder,
    start,
    hosts,
    site,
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
