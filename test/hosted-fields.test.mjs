import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryWorkspace } from './temporary-workspace.mjs';
import { initializeSite, openSite, restoreSite } from '../lib/hosted-app.mjs';
import { recordFields, checkRecordFields } from '../lib/hosted-fields.mjs';
import { treeFingerprint, scanFolder } from '../lib/ticket-workspace.mjs';
import { serveGoalCheck } from '../lib/goal-deployment.mjs';

const origin = 'https://inventory.example.test';
const file = 'peyton.records.json';
const defaults = { operatorName: '', tested: false, days: 0 };
const encode = collections => Buffer.from(JSON.stringify({ version: 1, collections }));
async function web(root, collections = undefined) {
  const folder = join(root, 'web');
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'index.html'), '<main>Asset inventory</main>');
  if (collections) await writeFile(join(folder, file), encode(collections));
  return folder;
}

test('migration manifests accept only bounded typed defaults and simple names', () => {
  const valid = { devices: defaults };
  assert.deepEqual(recordFields(encode(valid)), valid);
  const fields = n => Object.fromEntries(Array.from({ length: n }, (_, i) => ['a' + i, '']));
  for (const candidate of [
    Buffer.alloc(4097),
    Buffer.from('{"version":1,"collections":{"devices":{"__proto__":""}}}'),
    Buffer.from('{"version":1,"collections":{"devices":{"constructor":0}}}'),
    Buffer.from('{"version":2,"collections":{"devices":{"a":0}}}'),
    Buffer.from('{"version":1,"collections":{"devices":{"a":0}},"sql":"SELECT 1"}'),
    ...[
      null,
      [],
      {},
      { a: [] },
      { a: {} },
      { a: { age: 42 } },
      { a: { name: 'someone' } },
      { a: { tag: null } },
      { 'bad/name': defaults },
      { a: { 'a.path': 0 } },
      { a: fields(17) },
      { a: fields(16), b: fields(16), c: fields(16), d: fields(16), e: fields(1) }
    ].map(encode)
  ])
    assert.throws(() => recordFields(candidate));
});

test('ticket verification allows additions but rejects removed or retyped fields before review', async t => {
  const { dir } = await temporaryWorkspace(t, 'peyton-manifest-');
  const parent = join(dir, 'parent'),
    stage = join(dir, 'stage');
  await web(parent, { devices: defaults });
  const hash = async root => treeFingerprint(await scanFolder(root, { goal: true }));
  const project = { previousProjectId: 'base', projectFolder: parent, initialTree: await hash(parent) };
  await web(stage);
  assert.match(await checkRecordFields(project, stage, await hash(stage)), /Preserve/);
  await web(stage, { devices: { ...defaults, days: '' } });
  assert.match(await checkRecordFields(project, stage, await hash(stage)), /Preserve/);
  const before = await hash(stage);
  await web(stage, { devices: { ...defaults, region: '' } });
  assert.match(await checkRecordFields(project, stage, before), /changed/);
  assert.match(await checkRecordFields(project, stage, await hash(stage)), /Reference/);
  await writeFile(join(stage, 'web', 'app.mjs'), 'export const input = record => record.region');
  await writeFile(join(stage, 'app.test.mjs'), '// region');
  assert.match(await checkRecordFields(project, stage, await hash(stage)), /Reference/);
  await writeFile(join(stage, 'app.test.mjs'), "assert.equal(input({region:'west'}),'west');");
  assert.equal(await checkRecordFields(project, stage, await hash(stage)), '');
  await writeFile(join(stage, 'web', 'app.mjs'), "const fields = await fetch('/peyton.records.json');");
  assert.equal(await checkRecordFields(project, stage, await hash(stage)), '');
});

test('preview API projects defaults and enforces declared types while leaving other collections unchanged', async t => {
  const { dir, cleanup } = await temporaryWorkspace(t, 'peyton-preview-fields-');
  const preview = await serveGoalCheck(await web(dir, { devices: defaults }), true);
  cleanup.defer(() => preview.close());
  async function put(collection, data, revision = 0) {
    return fetch(preview.url + '/api/records/' + collection + '/item', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Workspace': 'a'.repeat(64) },
      body: JSON.stringify({ revision, data })
    });
  }
  assert.deepEqual((await (await put('devices', { label: 'VM' })).json()).data, { ...defaults, label: 'VM' });
  assert.equal((await put('devices', { days: 'x' }, 1)).status, 400);
  assert.equal((await put('devices', { operatorName: 'A' }, 1)).status, 200);
  assert.deepEqual((await (await put('devices', { label: 'name' }, 2)).json()).data, {
    ...defaults,
    label: 'name',
    operatorName: 'A'
  });
  assert.deepEqual((await (await put('notes', { days: 'x' })).json()).data, { days: 'x' });
});

test('SQL record additions survive existing rows, stale writers, archives, rollback and portable restore', async t => {
  const { dir, cleanup } = await temporaryWorkspace(t, 'peyton-fields-');
  const db = join(dir, 'site');
  initializeSite(db, origin);
  const site = openSite(db);
  cleanup.defer(() => site.close());
  const folder = await web(dir);
  const old = await site.activate(folder);
  const { code } = await site.admin('session', {});
  const response = await site.current().handle(
    new Request(origin + '/api/unlock', {
      method: 'POST',
      headers: { origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code })
    })
  );
  const cookie = response.headers.get('set-cookie').split(';')[0];
  const row = 'records/devices/one';
  const save = (revision, data, release = site.current()) =>
    release.handle(
      new Request(origin + '/api/' + row, {
        method: data ? 'PUT' : 'DELETE',
        headers: { cookie, origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision, data })
      })
    );
  const oldHandler = site.current();
  assert.equal((await save(0, { label: 'original' })).status, 200);
  await web(dir, { devices: defaults });
  const added = await site.activate(folder);
  assert.deepEqual((await site.status()).recordFields, { version: 1, collections: 1, fields: 3 });
  const expected = { revision: 1, archived: false, id: 'one', data: { label: 'original', ...defaults } };
  assert.deepEqual(await site.admin(row), expected);
  assert.deepEqual((await site.admin('records/devices')).items, [expected]);
  assert.equal((await save(1, { operatorName: 'A'.repeat(1000), days: 17 })).status, 200);
  assert.equal((await save(1, { label: 'stale' })).status, 409);
  assert.equal((await save(2, { label: 'B'.repeat(7500) })).status, 413);
  assert.equal((await save(2, { label: 'older client' }, oldHandler)).status, 200);
  assert.equal((await save(3)).status, 200);
  const archived = (await site.admin('records/devices?archived=1')).items[0];
  assert.equal(archived.data.days, 17);
  assert.equal(archived.data.tested, false);
  assert.equal(await site.activate(), old);
  assert.equal((await save(4, { label: 'after rollback' })).status, 200);
  const during = await site.admin(row);
  assert.equal(during.data.operatorName, 'A'.repeat(1000));
  assert.equal(during.data.days, 17);
  assert.equal(Object.hasOwn(during.data, 'tested'), false);
  // A rollback does not authorize recycling a field for a different type.
  await web(dir, { devices: { operatorName: 0 } });
  await assert.rejects(site.activate(folder), /Preserve/);
  assert.equal(site.current().hash, old);
  assert.equal(await site.activate(), added);
  assert.deepEqual(await site.admin(row), { ...during, data: { ...during.data, tested: false } });
  const backup = join(dir, 'backup'),
    restored = join(dir, 'restored');
  await site.backup(backup);
  await restoreSite(backup, restored);
  const copy = openSite(restored);
  cleanup.defer(() => copy.close());
  assert.deepEqual(await copy.admin(row), await site.admin(row));
  assert.deepEqual((await copy.status()).recordFields, (await site.status()).recordFields);
  assert.equal((await copy.status()).used, 1);
});

const extended = { ...defaults, team: '', dayCount: '', testState: 0 };
const mapping = { team: 'operatorName', dayCount: 'days', testState: 'tested' };
const v2 = (pairs = mapping, fields = extended) =>
  JSON.stringify({
    version: 2,
    collections: { devices: fields },
    aliases: { devices: pairs }
  });

test('record evolution permits disjoint inherited pairs and rejects ambiguous or undeclared aliases', async t => {
  for (const invalid of [
    {},
    [],
    null,
    { team: 'team' },
    { team: 'days', days: 'tested' },
    { team: 'dayCount', dayCount: 'team' },
    { team: 'operatorName', dayCount: 'operatorName' },
    { team: 'missing' },
    { foo: 'operatorName' },
    { team: '__proto__' },
    { team: null },
    { team: ['days'] },
    { constructor: 'days' }
  ])
    assert.throws(() => recordFields(Buffer.from(v2(invalid))), /disjoint/);
  const { dir } = await temporaryWorkspace(t, 'peyton-alias-ticket-');
  const parent = join(dir, 'parent'),
    stage = join(dir, 'stage');
  await web(parent, { devices: defaults });
  const folder = await web(stage);
  const hash = async root => treeFingerprint(await scanFolder(root, { goal: true }));
  const project = { previousProjectId: 'base', projectFolder: parent, initialTree: await hash(parent) };
  const check = async manifest => {
    await writeFile(join(folder, file), manifest);
    return checkRecordFields(project, stage, await hash(stage));
  };
  assert.match(await check(v2({ team: 'dayCount' })), /source/);
  assert.match(await check(v2({ tested: 'days' })), /destination/);
  assert.match(await check(v2()), /Reference/);
  await writeFile(
    join(folder, 'app.mjs'),
    'export const updated = ({team, dayCount, testState}) => [team, dayCount, testState]'
  );
  await writeFile(
    join(stage, 'app.test.mjs'),
    "assert.equal(updated({team:'field',dayCount:'3',testState:1})[0],'field')"
  );
  assert.equal(await check(v2()), '');
  await writeFile(join(parent, 'web', file), v2());
  project.initialTree = await hash(parent);
  assert.match(await check(encode({ devices: extended })), /Preserve every inherited record alias/);
});

test('preview rejects lossy alias conversions and contradictory pairs, accepts both generations of client', async t => {
  const { dir, cleanup } = await temporaryWorkspace(t, 'peyton-preview-alias-');
  const folder = await web(dir);
  const devices = { ...extended, count: '', countAsInt: 0, boolString: '', enabled: false };
  await writeFile(join(folder, file), v2({ ...mapping, countAsInt: 'count', enabled: 'boolString' }, devices));
  const preview = await serveGoalCheck(folder, true);
  cleanup.defer(() => preview.close());
  const put = async (data, revision = 0) => {
    const response = await fetch(preview.url + '/api/records/devices/one', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Workspace': 'a'.repeat(64) },
      body: JSON.stringify({ revision, data })
    });
    return { status: response.status, data: (await response.json()).data };
  };
  for (const invalid of [
    { team: 'A', operatorName: '' },
    { team: 5 },
    { dayCount: '01' },
    { dayCount: '0' },
    { dayCount: '1.0' },
    { days: 2.5 },
    { dayCount: '9007199254740992' },
    { dayCount: '-0' },
    { testState: 2 },
    { count: ' 1' },
    { boolString: 'false' }
  ])
    assert.equal((await put(invalid)).status, 400);
  const first = await put({ team: 'A', days: -1, testState: 1, countAsInt: 2, enabled: true });
  assert.deepEqual(first, {
    status: 200,
    data: {
      operatorName: 'A',
      team: 'A',
      days: -1,
      dayCount: '-1',
      tested: true,
      testState: 1,
      count: '2',
      countAsInt: 2,
      enabled: true,
      boolString: 'true'
    }
  });
  const old = await put({ ...first.data, operatorName: 'B', days: 0 }, 1);
  assert.equal(old.data.team, 'B');
  assert.equal(old.data.dayCount, '');
  assert.equal((await put({ operatorName: 'C', team: 'D' }, 2)).status, 400);
  const updated = await put({ ...old.data, team: 'C', testState: 0, dayCount: '9007199254740991', boolString: '' }, 2);
  assert.equal(updated.data.days, Number.MAX_SAFE_INTEGER);
  assert.equal(updated.data.tested, false);
  assert.equal(updated.data.operatorName, 'C');
  assert.equal(updated.data.enabled, false);
  assert.equal((await put({ dayCount: '1' }, 1)).status, 409);
});

test('SQLite preflight includes archives, blocks collisions atomically and preserves edits through rollback and restore', async t => {
  const { dir, cleanup } = await temporaryWorkspace(t, 'peyton-site-alias-');
  const db = join(dir, 'site');
  initializeSite(db, origin);
  const site = openSite(db);
  cleanup.defer(() => site.close());
  const folder = await web(dir, { devices: defaults });
  const first = await site.activate(folder);
  const oldClient = site.current();
  const { code } = await site.admin('session', {});
  const unlock = await oldClient.handle(
    new Request(origin + '/api/unlock', {
      method: 'POST',
      headers: { origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code })
    })
  );
  const cookie = unlock.headers.get('set-cookie').split(';')[0];
  const row = 'records/devices/old';
  const save = async (revision, data, client = site.current()) =>
    client.handle(
      new Request(origin + '/api/' + row, {
        method: data ? 'PUT' : 'DELETE',
        headers: { origin, cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision, data })
      })
    );
  assert.equal((await save(0, { operatorName: 'A', team: 'other', days: 3 })).status, 200);
  assert.equal((await save(1)).status, 200);
  await writeFile(join(folder, file), v2());
  await assert.rejects(site.activate(folder), /losslessly/);
  assert.equal(site.current().hash, first);
  assert.equal((await site.admin(row)).data.team, 'other');
  assert.equal((await save(2, { days: 1.5 })).status, 200);
  await assert.rejects(site.activate(folder), /losslessly/);
  assert.equal(site.pointer().previous, null);
  assert.equal((await site.status()).recordFields.version, 1);
  assert.equal((await save(3, { days: 3 })).status, 200);
  assert.equal((await save(4)).status, 200);
  const second = await site.activate(folder);
  const migrated = (await site.admin('records/devices?archived=1')).items[0];
  assert.deepEqual(migrated, {
    archived: true,
    revision: 5,
    id: 'old',
    data: { ...extended, operatorName: 'A', team: 'A', dayCount: '3', days: 3 }
  });
  assert.equal((await save(5, { team: 'B', testState: 1 })).status, 200);
  assert.equal((await save(5, { operatorName: 'C' }, oldClient)).status, 409);
  assert.equal((await save(6, { operatorName: 'C' }, oldClient)).status, 200);
  assert.equal((await site.admin(row)).data.team, 'C');
  assert.equal(await site.activate(), first);
  assert.equal((await save(7, { days: 1.5 })).status, 400);
  assert.equal((await save(7, { days: 7 })).status, 200);
  const during = await site.admin(row);
  assert.deepEqual(during.data, { days: 7, dayCount: '7', operatorName: 'C', team: 'C', tested: true, testState: 1 });
  await web(dir, { devices: extended });
  await assert.rejects(site.activate(folder), /Preserve historical/);
  assert.equal(await site.activate(), second);
  assert.deepEqual(await site.admin(row), during);
  assert.deepEqual((await site.status()).recordFields, { version: 2, collections: 1, fields: 6, aliases: 3 });
  const backup = join(dir, 'backup'),
    restored = join(dir, 'restored');
  await site.backup(backup);
  await restoreSite(backup, restored);
  const copy = openSite(restored);
  cleanup.defer(() => copy.close());
  assert.equal(await copy.activate(), first);
  assert.deepEqual(await copy.admin(row), during);
});

test('only self-hosted follow-ups receive the reversible migration instructions', async () => {
  const { cloudInstructions } = await import('../lib/goal-cloud-contract.mjs');
  const app = { goalApi: true, goalSelfHosted: true, goalPersistent: true };
  for (const type of ['scope', 'execute', 'review']) {
    assert.doesNotMatch(cloudInstructions(app, type), /"aliases"/);
    const followup = { ...app, previousProjectId: 'original' };
    const prompt = cloudInstructions(followup, type);
    assert.match(prompt, /"aliases":\{"assets":\{"team":"serviceOwner"\}\}/);
    assert.match(prompt, /Incompatible records block deployment/);
    assert.doesNotMatch(cloudInstructions({ ...followup, goalSelfHosted: false }, type), /"aliases"/);
  }
});
