import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkspace } from '../lib/ticket-workspace.mjs';
import { checkGroup, inspectOverlap } from '../lib/integration-group.mjs';
import { evidencePanel } from '../public/evidence-panel.js';

async function fixture(t, name, base, versions) {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'peyton-semantic-')));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const path = join(parent, 'project'),
    dataDir = join(parent, 'data');
  const project = {
    id: 'p',
    workspace: 'work',
    path,
    isolation: 'ticket',
    integration: true,
    autonomy: 'L4',
    updatedAt: 'now',
    testProfile: {
      version: 1,
      enabled: true,
      sources: [name],
      commands: [{ name: 'Acceptance', kind: 'test', argv: ['test'] }]
    }
  };
  await mkdir(path);
  await writeFile(join(path, name), base);
  const tickets = [],
    seen = [];
  for (const [i, source] of versions.entries()) {
    const id = 'ticket-' + i;
    const copy = await createWorkspace({ folder: path, dataDir, projectId: 'p', ticketId: id });
    await writeFile(join(copy.path, name), source);
    tickets.push({
      id,
      title: 'Ticket ' + i,
      projectId: 'p',
      workspace: 'work',
      status: 'review',
      revision: 1,
      phases: [{ status: 'completed' }],
      workCopy: { ...copy, status: 'active', folder: path }
    });
  }
  const app = {
    dataDir,
    projectPath: async x => x,
    queue: { preferences: () => ({}) },
    store: {
      all: () => tickets,
      get: (key, id) => (key === 'projects' ? project : tickets.find(t => t.id === id)),
      put: (_, row) => row
    },
    verificationOptions: {
      commandImpl: async (_, { root }) => {
        seen.push(await readFile(join(root, name), 'utf8'));
        return { passed: true, exitCode: 0, log: '2 passed' };
      }
    }
  };
  const run = () => checkGroup(app, project, tickets);
  return { app, project, tickets, seen, run };
}

test('AU-30 merges nested object keys across three tickets and never promotes a build-only check', async t => {
  const json = (a, b, c) => JSON.stringify({ prefs: { a, b, c } }) + '\n';
  const { run, seen, project, tickets } = await fixture(t, 'prefs.json', json(0, 0, 0), [
    json(1, 0, 0),
    json(0, 2, 0),
    json(0, 0, 3)
  ]);
  const checked = await run();
  assert.ok(checked.passed, checked.message);
  assert.deepEqual(checked.resolution.files[0].semantic.rules, ['object']);
  assert.deepEqual(JSON.parse(seen[0]), JSON.parse(json(1, 2, 3)));
  assert.equal(await readFile(join(project.path, 'prefs.json'), 'utf8'), json(0, 0, 0));
  assert.equal(await readFile(join(tickets[1].workCopy.path, 'prefs.json'), 'utf8'), json(0, 2, 0));
  project.testProfile.commands[0].kind = 'build';
  const missing = await run();
  assert.equal(missing.passed, false);
  assert.equal(missing.preview, '');
  assert.match(missing.message, /test command/);
});

test('AU-30 never chooses a side on delete/change, duplicate keys, competing array edits or incompatible scalars', async t => {
  for (const [a, b] of [
    ['{}', '{"x":1}'],
    ['{"x":1,"x":2}', '{"x":0,"y":1}'],
    ['{"x":[1]}', '{"x":[2]}'],
    ['{"x":true}', '{"x":false}']
  ]) {
    const { run, seen } = await fixture(t, 'prefs.json', '{"x":0}', [a, b]);
    assert.equal((await run()).passed, false);
    assert.deepEqual(seen, []);
  }
});

test('AU-30 combines adjacent Python mapping changes by key and runs the approved tests', async t => {
  const data = (a, b) => "OPTIONS = {\n    'a': " + a + ",\n    'b': " + b + ',\n}\n';
  const { run, seen, app } = await fixture(t, 'prefs.py', data(1, 2), [data(10, 2), data(1, 20)]);
  const checked = await run();
  assert.ok(checked.passed, checked.message);
  assert.deepEqual(seen, [data(10, 20)]);
  assert.equal(checked.resolution.files[0].semantic.resolved, 1);
  app.verificationOptions.commandImpl = async () => ({ passed: false, exitCode: 1, log: '2 failed', error: 'failure' });
  const failed = await run();
  assert.equal(failed.passed, false);
  assert.equal(failed.preview, '');
});

test('AU-30 refuses a duplicate constant key in an otherwise mergeable Python dictionary and explains partial progress', async t => {
  const data = (rows, changes) =>
    "ID = 'private-value'\nDATA = {\n" + rows + '}\n# separator\nOTHER = {\n' + changes + '}\n';
  const { app, project, tickets, seen, run } = await fixture(t, 'prefs.py', data('', "    'x': 1,\n"), [
    data('    ID: 1,\n', "    'x': 3,\n"),
    data("    'private-value': 2,\n", "    'x': 1,\n    'y': 5,\n")
  ]);
  const result = await run();
  assert.equal(result.passed, false);
  const policy = result.resolution.files[0].semantic;
  assert.equal(policy.resolved, 1);
  assert.deepEqual(policy.hazards, ['key']);
  assert.ok(!JSON.stringify(result).includes('private-value'));
  tickets[0].questions = [{ answer: '' }];
  project.integration = false;
  const overlap = await inspectOverlap(
    app,
    project,
    tickets.map(t => ({ ticketId: t.id }))
  );
  const html = String(evidencePanel({ tickets, autopilot: [{ projectId: 'p', overlap }] }, project, x => x));
  assert.match(html, /same dictionary key/);
  assert.match(html, /1 of 2/);
  assert.deepEqual(seen, []);
});

test('AU-30 matches Python functions independently of declaration order and refuses competing bodies', async t => {
  const fn = (name, n) => 'def ' + name + '():\n    return ' + n + '\n';
  const base = fn('initial', 0);
  const { run, seen } = await fixture(t, 'helpers.py', base, [base + fn('left', 1), base + fn('right', 2)]);
  const checked = await run();
  assert.ok(checked.passed, checked.message);
  assert.ok(seen[0].includes(fn('left', 1)) && seen[0].includes(fn('right', 2)));
  const other = await fixture(t, 'helpers.py', base, [fn('initial', 1), fn('initial', 2)]);
  assert.equal((await other.run()).passed, false);
  assert.deepEqual(other.seen, []);
});

test('AU-30 composes Swift member and initializer additions, gated on a complete parse', async t => {
  const swift = (name, added) =>
    'struct Profile {\n    let ' +
    name +
    ': String\n' +
    (added ? '    let pinned: Bool\n' : '') +
    '}\n\nfunc render() {\n    Profile(' +
    name +
    ': value, ' +
    (added ? 'pinned: pinned, ' : '') +
    'other: other)\n}\n';
  const { run, seen } = await fixture(t, 'Profile.swift', swift('tag', false), [
    swift('label', false),
    swift('tag', true)
  ]);
  const checked = await run();
  assert.ok(checked.passed, checked.message);
  assert.deepEqual(seen, [swift('label', true)]);
  assert.equal(checked.resolution.files[0].semantic.resolved, 2);
});

test('AU-30 requires detectable tests and verifies the merged bytes after the command finishes', async t => {
  const { app, run, project } = await fixture(t, 'prefs.json', '{"a":0,"b":0}', ['{"a":1,"b":0}', '{"a":0,"b":2}']);
  app.verificationOptions.commandImpl = async () => ({ passed: true, exitCode: 0, log: 'all good' });
  assert.match((await run()).message, /evidence/);
  // Exercise the semantic check independently of the profile source guard.
  await writeFile(join(project.path, 'main.js'), 'export const main = true;');
  project.testProfile.sources = ['main.js'];
  app.verificationOptions.commandImpl = async (_, { root }) => {
    await writeFile(join(root, 'prefs.json'), '{}');
    return { passed: true, exitCode: 0, log: '2 passed' };
  };
  const stale = await run();
  assert.equal(stale.passed, false);
  assert.match(stale.message, /changed/);
});

test('AU-30 does not rewrite snippets inside multiline strings', async t => {
  const py = x => 'DOC = """\n' + x + '"""\n';
  const item = (a, b) => "    'x': " + a + ",\n    'y': " + b + ',\n';
  const swift = x => 'let example = """\n' + x + '"""\n';
  for (const [name, base, versions] of [
    ['source.py', py(item(0, 0)), [py(item(1, 0)), py(item(0, 1))]],
    [
      'View.swift',
      swift('let tag: String\n'),
      [swift('let id: String\n'), swift('let tag: String\nlet pinned: Bool\n')]
    ]
  ]) {
    const { seen, run } = await fixture(t, name, base, versions);
    assert.equal((await run()).passed, false);
    assert.deepEqual(seen, []);
  }
});

test(
  'AU-30 checks both independent behaviours in the macOS verification sandbox',
  { skip: process.platform !== 'darwin' },
  async t => {
    const { app, project, run } = await fixture(t, 'options.json', '{"width":0,"height":0}', [
      '{"width":10,"height":0}',
      '{"width":0,"height":20}'
    ]);
    delete app.verificationOptions.commandImpl;
    const suite = `import unittest,json,pathlib
options=json.loads(pathlib.Path("options.json").read_text())
class Acceptance(unittest.TestCase):
    def test_width(self): self.assertEqual(options["width"],10)
    def test_height(self): self.assertEqual(options["height"],20)
unittest.main()
`;
    await writeFile(join(project.path, 'checks.py'), suite);
    project.testProfile.commands[0].argv = ['/usr/bin/python3', '-I', '-B', 'checks.py'];
    const result = await run();
    assert.ok(result.passed, result.message);
    assert.equal(result.checks[0].tests.count, 2);
  }
);
