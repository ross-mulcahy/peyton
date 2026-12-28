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
