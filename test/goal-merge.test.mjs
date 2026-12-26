import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { goalMerger, resolvedGoalFile } from '../lib/goal-merge.mjs';
import { scanFolder } from '../lib/ticket-workspace.mjs';

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'peyton-merge-')));
  t.after(() => rm(root, { force: true, recursive: true }));
  return async (original, variants, path = 'data.json') => {
    const versions = await Promise.all(
      [original, ...variants].map(async (value, n) => {
        const id = 'ticket' + n;
        const folder = join(root, id);
        await mkdir(dirname(join(folder, path)), { recursive: true });
        if (value === undefined) return { id, folder };
        const text = typeof value === 'string' ? value : JSON.stringify(value);
        await writeFile(join(folder, path), text);
        const file = (await scanFolder(folder, { goal: true }))[path];
        return { id, folder, file };
      })
    );
    const [base, ...writers] = versions;
    return {
      writers,
      merge: (allowRepair = true, branches = writers) => goalMerger()(path, base, branches, allowRepair)
    };
  };
}

test('disjoint nested changes merge once against the ancestor across many independent writers', async t => {
  const prepare = await fixture(t);
  const object = { inbox: { labels: { active: 'En cours', old: 'Obsolète' }, visible: true }, note: null };
  const changed = patch => ({ ...object, inbox: { ...object.inbox, labels: { ...object.inbox.labels, ...patch } } });
  const updates = [
    changed({ active: 'Ouvert', pending: 'En attente' }),
    changed({ old: undefined, archived: 'Archivé' }),
    changed({ active: 'Ouvert', archived: 'Archivé' }),
    { ...object, inbox: { ...object.inbox, visible: false } },
    changed({ toString: 'value', custom: [1, 2] })
  ];
  const render = value => JSON.stringify(value, null, '\t').replaceAll('\n', '\r\n') + '\r\n';
  const { merge, writers } = await prepare(render(object), updates.map(render));
  const result = await merge(false);
  assert.equal(result.marked, false);
  assert.equal(
    result.bytes.toString(),
    render({
      inbox: {
        labels: { active: 'Ouvert', archived: 'Archivé', custom: [1, 2], pending: 'En attente', toString: 'value' },
        visible: false
      },
      note: null
    })
  );
  assert.deepEqual(await merge(true, writers.toReversed()), result);
  assert.deepEqual(
    await merge(
      false,
      writers.map((v, i) => ({ ...v, id: 'alternate' + (writers.length - i) }))
    ),
    result
  );
  for (const [i, writer] of writers.entries())
    assert.equal(await readFile(join(writer.folder, 'data.json'), 'utf8'), render(updates[i]));
});

test('same leaf, arrays, add/add, type changes, removal and deliberate reverts require the integrator', async t => {
  const prepare = await fixture(t);
  const base = { obj: { left: 1, right: 2, ids: [1, 2] } };
  const patch = fields => ({ obj: { ...base.obj, ...fields } });
  for (const variants of [
    [patch({ left: 3 }), patch({ right: 4 }), patch({ left: 4 })],
    [patch({ left: undefined }), patch({ left: null })],
    [patch({ ids: [0, 2] }), patch({ ids: [1, 3] })],
    [patch({ newKey: { x: 1 } }), patch({ newKey: { y: 2 } })],
    [{ obj: null }, patch({ right: true })],
    [{}, patch({ left: 5 })],
    [base, patch({ right: 8 })]
  ]) {
    const { merge } = await prepare(base, variants);
    assert.equal(await merge(false), null);
    const result = await merge();
    assert.equal(result.marked, true);
    for (const variant of [base, ...variants])
      assert.ok(result.bytes.toString().includes('\n' + JSON.stringify(variant) + '\n'));
  }
});

test('invalid, lossy, deeply nested and hazardous inputs cannot be marked or accepted as repairs', async t => {
  const prepare = await fixture(t);
  for (const invalid of [
    '{"entry":{"a":1,"a":2}}',
    '{"entry":{"a":1,"\\u0061":2}}',
    '{"entry":[{"__proto__":{}}]}',
    '{"entry":{"prototype":2}}',
    '{"entry":{"constructor":3}}',
    '{"entry":{"number":9007199254740993}}',
    '{"entry":{"value":-0}}',
    '{"entry":' + '['.repeat(65) + ']'.repeat(65) + '}',
    '{"entry":bad}'
  ]) {
    const { merge, writers } = await prepare({ entry: {} }, [invalid, { entry: { other: true } }]);
    assert.equal(await merge(), null);
    assert.equal(await resolvedGoalFile(writers[0].folder, 'data.json', writers[0].file), false);
  }
  const { merge } = await prepare('{\n        "entry": {}\n}', [
    { entry: { items: Array(14000).fill(0) } },
    { entry: { label: 'big' } }
  ]);
  assert.equal(await merge(), null);
});

test('root package metadata can join without combining scripts, dependencies, lockfiles or policy', async t => {
  const prepare = await fixture(t);
  const base = { name: 'fixture', private: true, scripts: { test: 'node --test' }, description: 'initial' };
  const description = { ...base, description: 'new' };
  const keywords = { ...base, keywords: ['host', 'agent'] };
  const { merge } = await prepare(base, [description, keywords], 'package.json');
  const result = await merge(false);
  assert.equal(result.marked, false);
  assert.deepEqual(JSON.parse(result.bytes.toString()), { ...keywords, description: 'new' });
  for (const change of [
    { description: 'disputed' },
    { keywords: [{ name: 'bad' }] },
    { scripts: { test: 'node --test example.js' } },
    { scripts: undefined },
    { private: false },
    { dependencies: { demo: '1.0.0' } },
    { version: '2.0.0' },
    { name: 'changed' },
    { exports: { '.': './main.js' } }
  ]) {
    const bad = await prepare(base, [description, { ...base, ...change }], 'package.json');
    assert.equal(await bad.merge(), null);
  }
  for (const path of ['package-lock.json', 'nested/package.json', 'Package.json', 'tsconfig.json']) {
    const bad = await prepare(base, [description, keywords], path);
    assert.equal(await bad.merge(), null);
  }
  const created = await prepare(undefined, [description, keywords], 'package.json');
  assert.equal(await created.merge(), null);
});
