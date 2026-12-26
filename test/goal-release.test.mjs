import test from 'node:test';
import { createGoalHealth } from '../lib/goal-health.mjs';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { chmod, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { temporaryWorkspace } from './temporary-workspace.mjs';
import { scanFolder, treeFingerprint } from '../lib/ticket-workspace.mjs';
import { cloudTarget, probeCloud } from '../lib/goal-cloud.mjs';
import { deployPersistent, manageRelease, ownerKey, productionRelease, recordRelease } from '../lib/goal-release.mjs';

const team = 'sample',
  url = 'https://release.space.fast/',
  spaceId = 'spc_test';
const signal = new AbortController().signal;
test('persistent publishing requires explicit opt-in and binds feedback to the original team', () => {
  const prior = { project: { workspace: 'personal', goalPersistent: true, cloudTeam: team } };
  const input = { product: 'persistent', cloudTeam: team };
  assert.equal(cloudTarget(input, 'personal', null), team);
  assert.equal(cloudTarget({ product: 'persistent' }, 'personal', prior), team);
  assert.equal(cloudTarget({}, 'personal', prior), null);
  assert.throws(() => cloudTarget(input, 'work', prior));
  assert.throws(() => cloudTarget({ ...input, cloudTeam: 'other' }, 'personal', prior));
  assert.throws(() => cloudTarget(input, 'personal', { project: { goalCloud: true } }));
});

test('one protected owner file per site, no replacement, fallback or link following', async t => {
  const { dir } = await temporaryWorkspace(t, 'owner-');
  const secret = await ownerKey(dir, 'goal', true);
  assert.match(secret, /^[a-f0-9]{64}$/);
  assert.equal(await ownerKey(dir, 'goal'), secret);
  await assert.rejects(ownerKey(dir, 'goal', true));
  await assert.rejects(ownerKey(dir, '../goal'));
  const file = join(dir, 'goal-owners', 'goal');
  await symlink(file, join(dir, 'goal-owners', 'link'));
  await assert.rejects(ownerKey(dir, 'link'));
  await chmod(file, 0o644);
  await assert.rejects(ownerKey(dir, 'goal'));
});

async function fixture(t) {
  const { dir } = await temporaryWorkspace(t, 'release-');
  const projects = new Map(),
    settings = new Map(),
    events = [];
  const app = {
    dataDir: dir,
    goalRoot: join(dir, 'builds'),
    autopilot: { status: id => settings.get('autopilot:' + id) },
    store: {
      atomic: op => op(),
      all: table => [...(table === 'projects' ? projects : settings).values()],
      get: (table, id) => (table === 'projects' ? projects : settings).get(id),
      put: (_, row) => settings.set(row.id, row)
    }
  };
  const write = (id, change) => settings.set('autopilot:' + id, { ...app.autopilot.status(id), ...change });
  async function add(id, previous) {
    const root = join(app.goalRoot, id, 'Build');
    await mkdir(join(root, 'web'), { recursive: true });
    await writeFile(join(root, 'web/index.html'), '<main>' + id + '</main>');
    const hash = treeFingerprint(await scanFolder(root, { goal: true }));
    const project = {
      id,
      workspace: 'personal',
      goalProject: true,
      goalCloud: true,
      goalWeb: true,
      goalPersistent: true,
      cloudTeam: team,
      cloudRoot: 'one',
      ...(previous
        ? { previousProjectId: previous, cloudBaseVersion: app.autopilot.status(previous).cloud.versionId }
        : {})
    };
    projects.set(id, project);
    write(id, {
      id: 'autopilot:' + id,
      status: 'finished',
      runId: 'mission-' + id,
      cloud: { status: 'publishing' },
      delivery: {
        hash,
        path: root,
        receipts: [{ tree: hash }],
        tests: { status: 'observed', count: 1 },
        viewports: ['desktop', 'mobile']
      }
    });
    return project;
  }
  const site = { live: null, version: 0 };
  const client = async folder => async args => {
    const live = site.live;
    const space = {
      id: spaceId,
      teamSlug: team,
      liveUrl: url,
      audience: { level: 'Public', message: 'Public' },
      channels: { live: { versionId: live } }
    };
    if (args[0] === 'spaces') return { space, liveVersion: { id: live, status: 'ready' } };
    if (args[0] === 'rollback') {
      events.push('rollback');
      assert.ok(args.includes('--no-refresh-rewrites'));
      site.live = args[1];
      if (site.lostAck) throw Error('timeout');
      return {};
    }
    assert.equal(args[0], 'publish');
    if (args.includes('--dry-run'))
      return {
        target: live ? { spaceRef: site.wrongSpace ? 'spc_wrong' : spaceId } : null,
        access: 'public',
        files: { entries: [{ path: '__spacefast/functions/bundles/fixture' }] }
      };
    const source = await readFile(join(folder, 'handler.js'), 'utf8');
    assert.ok(!source.includes(await ownerKey(dir, 'one')));
    assert.ok(source.includes('/api/unlock'));
    events.push('publish');
    site.live = 'ver_' + ++site.version;
    return { space, version: { id: site.live } };
  };
  const probe = async (target, hash, index, signal, request, key) => {
    assert.equal(target, url);
    assert.equal(key, await ownerKey(dir, 'one'));
    assert.ok(index.toString().startsWith('<main>'));
    events.push('probe:' + site.live);
    if (site.bad === site.live) throw Error('rejected');
    const revision = site.reset === site.live ? 0 : 7;
    if (site.externalChange) site.live = site.externalChange;
    return { revision, records: site.lostRecords === site.live ? 0 : 4 };
  };
  const options = { client, probe, delays: [0] };
  const deploy = async project => {
    const cloud = await deployPersistent(app, project, app.autopilot.status(project.id).delivery, signal, options);
    recordRelease(app, project, cloud, write);
    return cloud;
  };
  const act = (id, action, expectedVersion) =>
    manageRelease(app, id, { action, workspace: 'personal', expectedVersion }, options);
  return { app, add, deploy, site, act, events, options };
}

test('verified release links allow rollback and reactivation, never to an arbitrary or stale version', async t => {
  const { app, add, deploy, site, act, events } = await fixture(t);
  const first = await deploy(await add('one'));
  assert.equal(first.status, 'live', first.reason);
  const next = await deploy(await add('two', 'one'));
  assert.equal(next.status, 'live', next.reason);
  assert.equal(productionRelease(app, 'one', 'superseded').cloud.nextProjectId, 'two');
  await assert.rejects(act('two', 'rollback', 'ver_other'));
  await assert.rejects(act('one', 'rollback', 'ver_1'));
  site.live = 'ver_unrelated';
  await assert.rejects(act('two', 'rollback', 'ver_2'));
  assert.ok(!events.includes('rollback'));
  site.live = 'ver_2';
  site.lostAck = true;
  await act('two', 'rollback', 'ver_2');
  assert.equal(site.live, 'ver_1');
  assert.equal(productionRelease(app, 'one').cloud.versionId, site.live);
  await act('one', 'restore', 'ver_1');
  assert.equal(site.live, 'ver_2');
  assert.equal(productionRelease(app, 'two').cloud.versionId, site.live);
  assert.equal(events.filter(x => x === 'publish').length, 2);
});
test('failed update restores only its own predecessor and checks it against its original build', async t => {
  const { app, add, deploy, site, events } = await fixture(t);
  await deploy(await add('one'));
  site.bad = 'ver_2';
  const result = await deploy(await add('two', 'one'));
  assert.equal(result.status, 'rolled-back', result.reason);
  assert.deepEqual(events.slice(-3), ['probe:ver_2', 'rollback', 'probe:ver_1']);
  assert.equal(productionRelease(app, 'one').cloud.versionId, site.live);
  assert.throws(() => productionRelease(app, 'two'));
});
test('a healthy but empty replacement database cannot pass the update gate', async t => {
  const { add, deploy, site } = await fixture(t);
  await deploy(await add('one'));
  site.reset = 'ver_2';
  assert.equal((await deploy(await add('two', 'one'))).status, 'rolled-back');
  assert.equal(site.live, 'ver_1');
});
test('a concurrent external rollback before dispatch is never reversed', async t => {
  const { add, deploy, site, act, events } = await fixture(t);
  await deploy(await add('one'));
  await deploy(await add('two', 'one'));
  site.externalChange = 'ver_1';
  await assert.rejects(act('two', 'rollback', 'ver_2'));
  assert.ok(!events.includes('rollback'));
  assert.equal(site.live, 'ver_1');
});
test('wrong dry-run target blocks an update before any write', async t => {
  const { add, deploy, site, events } = await fixture(t);
  await deploy(await add('one'));
  site.wrongSpace = true;
  assert.equal((await deploy(await add('two', 'one'))).status, 'blocked');
  assert.equal(events.filter(x => x === 'publish').length, 1);
  assert.equal(site.live, 'ver_1');
});
test('persistent deployment check proves isolated storage and rejects publicly readable state without writing customer data', async () => {
  const request = async (target, options) => {
    assert.equal(options.method, undefined);
    if (target.pathname === '/') return new Response('demo');
    if (target.pathname === '/api/health') return Response.json({ release: 'release' });
    if (target.pathname === '/api/probe') {
      assert.equal(options.headers['X-Workspace'], 'key');
      return Response.json({ ok: true, release: 'release' });
    }
    if (options.headers?.['X-Workspace'] === 'key') return Response.json({ revision: 3, data: {} });
    assert.equal(options.headers, undefined);
    return new Response('', { status: 401 });
  };
  assert.equal(await probeCloud(url, 'release', Buffer.from('demo'), signal, request, 'key'), 3);
  await assert.rejects(
    probeCloud(
      url,
      'release',
      Buffer.from('demo'),
      signal,
      (t, o) => (t.pathname === '/api/state' ? Response.json({}) : request(t, o)),
      'key'
    ),
    /storage/
  );
});
test('a replacement missing records fails verification even if the state revision stayed current', async t => {
  const { add, deploy, site } = await fixture(t);
  await deploy(await add('one'));
  site.lostRecords = 'ver_2';
  assert.equal((await deploy(await add('two', 'one'))).status, 'rolled-back');
  assert.equal(site.live, 'ver_1');
});
test('member actions return ephemeral links only for the current authorized deployment', async t => {
  const { app, add, deploy, site, options } = await fixture(t);
  const cloud = await deploy(await add('one'));
  const details = {
    id: 'synthetic',
    name: 'Test',
    role: 'viewer',
    status: 'invited',
    expiresAt: new Date(Date.now() + 600000).toISOString()
  };
  const code = 'a'.repeat(64);
  let calls = 0;
  const request = async (address, opts) => {
    calls++;
    assert.equal(address.href, new URL('/api/members', cloud.url).href);
    assert.equal(opts.headers['X-Workspace'], await ownerKey(app.dataDir, 'one'));
    assert.equal(opts.redirect, 'error');
    return Response.json({ member: details, code });
  };
  const invite = () =>
    manageRelease(
      app,
      'one',
      { action: 'invite', role: 'viewer', name: 'Test', workspace: 'personal', expectedVersion: cloud.versionId },
      { ...options, request }
    );
  assert.deepEqual(await invite(), { member: details, url: new URL('/_peyton#' + code, cloud.url).href });
  assert.ok(!JSON.stringify(app.store.all('local_settings')).includes(code));
  site.live = 'ver_other';
  await assert.rejects(invite());
  assert.equal(calls, 1);
});
test('monitor persists watermarks, groups consecutive failures, alerts on recovery and skips changed releases', async t => {
  const { app, add, deploy } = await fixture(t);
  const first = await deploy(await add('one'));
  const notices = [];
  app.notifyUpdate = x => notices.push(x);
  let time = Date.parse(first.checkedAt);
  let checks = 0,
    records = 6;
  const monitor = createGoalHealth(app, {
    clock: () => time,
    inspect: async () => {
      checks++;
      return { minimumRevision: 9, minimumRecords: records };
    }
  });
  const later = () => {
    time += 300000;
    return monitor.tick();
  };
  await monitor.tick();
  assert.equal(checks, 0);
  await Promise.all([later(), monitor.tick()]);
  assert.equal(checks, 1);
  assert.equal(productionRelease(app, 'one').cloud.minimumRecords, 6);
  records = 5;
  assert.equal((await later()).status, 'degraded');
  assert.equal((await later()).status, 'degraded');
  assert.equal((await later()).status, 'unavailable');
  await later();
  assert.equal(notices.length, 1);
  records = 7;
  assert.equal((await later()).status, 'healthy');
  assert.deepEqual(
    notices.map(n => n.kind),
    ['attention', 'complete']
  );
  await monitor.close();
  await later();
  assert.equal(checks, 6);
  const stale = createGoalHealth(app, {
    clock: () => time,
    inspect: async () => {
      const saved = app.autopilot.status('one');
      app.store.put('local_settings', { ...saved, cloud: { ...saved.cloud, versionId: 'ver_new', health: undefined } });
      return { minimumRevision: 10, minimumRecords: 10 };
    }
  });
  await stale.tick();
  assert.equal(productionRelease(app, 'one').cloud.health, undefined);
  await stale.close();
});
test('a confirmed outage permits explicit rollback with the last known data counts, never to a mismatched version', async t => {
  const { app, add, deploy, site, act, events } = await fixture(t);
  await deploy(await add('one'));
  await deploy(await add('two', 'one'));
  site.bad = 'ver_2';
  await assert.rejects(act('two', 'rollback', 'ver_2'));
  const saved = app.autopilot.status('two');
  app.store.put('local_settings', {
    ...saved,
    cloud: { ...saved.cloud, health: { status: 'unavailable', failures: 3 } }
  });
  site.live = 'ver_other';
  await assert.rejects(act('two', 'rollback', 'ver_2'));
  assert.ok(!events.includes('rollback'));
  site.live = 'ver_2';
  await act('two', 'rollback', 'ver_2');
  assert.equal(site.live, 'ver_1');
  assert.equal(productionRelease(app, 'one').cloud.minimumRecords, 4);
});
