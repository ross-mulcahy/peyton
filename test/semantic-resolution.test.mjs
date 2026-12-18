import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkspace } from '../lib/ticket-workspace.mjs';
import { checkGroup, inspectOverlap } from '../lib/integration-group.mjs';
import { evidencePanel } from '../public/evidence-panel.js';

async function fixture(t, name, base, versions, extra = {}) {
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
  for (const [file, values] of Object.entries(extra)) await writeFile(join(path, file), values[0]);
  const tickets = [],
    seen = [];
  for (const [i, source] of versions.entries()) {
    const id = 'ticket-' + i;
    const copy = await createWorkspace({ folder: path, dataDir, projectId: 'p', ticketId: id });
    await writeFile(join(copy.path, name), source);
    for (const [file, values] of Object.entries(extra)) await writeFile(join(copy.path, file), values[i + 1]);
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

async function modelFixture(t, name = 'layout.py') {
  const { createProviders } = await import('../lib/providers.mjs');
  const { proposeRepair } = await import('../lib/model-repair.mjs');
  const source = expr => 'def area(x):\n    return ' + expr + '\n\n# end\n';
  const { app, project, tickets, seen } = await fixture(t, name, source('x'), [source('x * 2'), source('x + 3')]);
  project.folderAccess = { path: project.path, mode: 'read-write' };
  const requests = [];
  for (const ticket of tickets) {
    ticket.phases[0].assignment = { provider: 'codex', model: 'fixture', effort: 'medium' };
    ticket.acceptance = 'Preserve both operations';
  }
  app.queue.current = () => null;
  app.allowedProviders = () => ['codex'];
  app.providers = createProviders({
    codex: async input => {
      requests.push(input);
      input.onEvent({ type: 'usage', usage: { input_tokens: 43, output_tokens: 22 } });
      const { files } = JSON.parse(input.prompt.split('\n').at(-1));
      const slot = files[0].slots[0];
      return { status: 'proposed', edits: [{ id: slot.id, code: '    return x * 2 + 3\n' }] };
    }
  });
  const state = {
    scoped: true,
    level: 'L4',
    runId: 'scoped',
    ticketIds: tickets.map(t => t.id),
    conflictRepair: { status: 'requested' }
  };
  return {
    app,
    project,
    tickets,
    seen,
    requests,
    state,
    source,
    propose: (budget = 100000) => proposeRepair(app, project, state, AbortSignal.timeout(20000), () => true, budget)
  };
}

test('AU-31 a subscription proposal is confined to disputed lines and rechecked against real inputs', async t => {
  const { app, project, tickets, seen, requests, source, propose } = await modelFixture(t);
  const proposal = await propose();
  assert.equal(proposal.status, 'draft', proposal.message);
  assert.equal(proposal.tokens, 65);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].credentials, null);
  assert.equal(requests[0].run.allowEdits, false);
  assert.equal(requests[0].run.benchmarkTextOnly, true);
  assert.ok(!JSON.stringify(proposal).includes('return x'));
  assert.deepEqual(seen, []);
  const result = await checkGroup(app, project, tickets, undefined, proposal);
  assert.ok(result.passed, result.message);
  assert.ok(result.resolution.files[0].semantic.rules.includes('model'));
  assert.deepEqual(seen, [source('x * 2 + 3')]);
  assert.equal(await readFile(join(project.path, 'layout.py'), 'utf8'), source('x'));
  assert.equal(await readFile(join(tickets[0].workCopy.path, 'layout.py'), 'utf8'), source('x * 2'));
  await writeFile(join(project.path, 'other.py'), 'new = 1');
  assert.equal((await checkGroup(app, project, tickets, undefined, proposal)).passed, false);
  assert.equal(seen.length, 1);
  assert.equal(requests.length, 1);
});

test('AU-31 held L4 work can produce a draft but never tests, approval or an automatic retry', async t => {
  const { app, project, state, tickets, requests, seen } = await modelFixture(t);
  const { createOutcomeChecks } = await import('../lib/outcome-autopilot.mjs');
  const { outcomeScope } = await import('../lib/mission-budget.mjs');
  tickets[0].questions = [{ answer: '' }];
  project.integration = false;
  app.maintain = async fn => fn();
  app.hasActive = () => false;
  let current = {
    ...state,
    status: 'running',
    scope: outcomeScope(project),
    checks: [],
    startedAt: new Date().toISOString(),
    limits: { maxMinutes: 1, maxTokens: 100000 }
  };
  let finish;
  const completed = new Promise(resolve => {
    finish = resolve;
  });
  const checks = createOutcomeChecks(
    app,
    () => current,
    (_, patch) => (current = { ...current, ...patch }),
    finish,
    Date.now
  );
  assert.equal(checks.advance(current, project, tickets, []), true);
  assert.equal(current.conflictRepair.status, 'pending');
  await completed;
  assert.equal(current.conflictRepair.status, 'draft', current.conflictRepair.message);
  assert.equal(checks.advance(current, project, tickets, []), false);
  assert.equal(requests.length, 1);
  assert.deepEqual(seen, []);
  assert.equal(tickets[0].questions[0].answer, '');
  const html = String(evidencePanel({ tickets, autopilot: [{ projectId: 'p', ...current }] }, project, x => x));
  assert.match(html, /Syntax checked · untested/);
  await checks.close();
});

test('AU-31 refuses unselected, metered, manually paused, over-budget or test-file requests', async t => {
  const f = await modelFixture(t);
  f.state.scoped = false;
  assert.equal((await f.propose()).calls, 0);
  f.state.scoped = true;
  assert.equal((await f.propose(1200)).calls, 0);
  f.app.queue.current = () => ({ manualPause: true });
  assert.equal((await f.propose()).calls, 0);
  f.app.queue.current = () => null;
  f.app.allowedProviders = () => ['openrouter'];
  assert.equal((await f.propose()).calls, 0);
  assert.deepEqual(f.requests, []);
  const tests = await modelFixture(t, 'test_layout.py');
  assert.equal((await tests.propose()).calls, 0);
});

test('AU-31 rejects tool activity, partial output, syntax errors, tampering and stale inputs', async t => {
  const { app, tickets, propose, seen } = await modelFixture(t);
  const provider = app.providers.get('codex');
  for (const change of [
    (input, raw) => {
      input.onEvent({ type: 'command_execution' });
      return raw;
    },
    () => ({ status: 'proposed', edits: [] }),
    (input, raw) => ({
      ...raw,
      edits: [{ ...raw.edits[0], code: JSON.parse(input.prompt.split('\n').at(-1)).files[0].slots[0].left }]
    }),
    (_, raw) => ({ ...raw, edits: [{ ...raw.edits[0], code: '    return (\n' }] }),
    async (_, raw) => {
      tickets[0].revision++;
      return raw;
    }
  ]) {
    app.providers.get = () => ({ ...provider, run: async input => change(input, await provider.run(input)) });
    const result = await propose();
    assert.equal(result.status, 'blocked');
    assert.equal(result.draft, undefined);
  }
  app.providers.get = () => provider;
  const ok = await propose();
  const { loadDraft } = await import('../lib/conflict-draft.mjs');
  await writeFile(join(app.dataDir, 'conflict-drafts', ok.draft + '.json'), '{}');
  await assert.rejects(loadDraft(app.dataDir, ok.draft), /changed/);
  assert.deepEqual(seen, []);
});

async function linkedFixture(t, { extra = '', swift = false, tests = false, table = 'SAMPLE_ROWS' } = {}) {
  const { proposeRepair } = await import('../lib/model-repair.mjs');
  const { createProviders } = await import('../lib/providers.mjs');
  const source = (key = '', name = '') =>
    (name === 'first' ? "SAMPLE_ROW_UID = '4'\n" : '') +
    '# dataset\n# example\n' +
    table +
    " = {\n    '1': 'item',\n" +
    (key ? '    ' + key + ": '" + name + "',\n" : '') +
    '}\n# selection\n# choices\n' +
    (name === 'second' ? "SAMPLE_LISTS = {'open': ('Open', ('1', '4'))}\n" + extra : '');
  const view = (n, body) => 'let revision = ' + n + '\n// example\n// divider\nfunc smokeLookup() {\n' + body + '}\n';
  const selector = '    guard let row = rows.first(where: { $0.uid == "4" }) else {\n        return\n    }\n';
  const companions = {};
  if (swift) companions['Rows.swift'] = [view(1, ''), view(2, ''), view(3, selector)];
  if (tests) companions['test_rows.py'] = ['# test\n', '# test\n', "assert row.uid == '4'\n"];
  const f = await fixture(
    t,
    'rows.py',
    source(),
    [source('SAMPLE_ROW_UID', 'first'), source("'4'", 'second')],
    companions
  );
  const { app, project, tickets } = f;
  project.folderAccess = { mode: 'read-write', path: project.path };
  app.queue.current = () => null;
  const state = {
    scoped: true,
    level: 'L4',
    runId: 'shared',
    ticketIds: tickets.map(t => t.id),
    conflictRepair: { status: 'requested', localOnly: true }
  };
  const requests = [];
  for (const ticket of tickets) ticket.phases[0].assignment = { provider: 'codex', model: 'fixture', effort: 'medium' };
  app.allowedProviders = () => ['codex'];
  app.providers = createProviders({
    codex: async input => {
      requests.push(input);
      input.onEvent({ type: 'usage', usage: { input_tokens: 10, output_tokens: 5 } });
      const { files } = JSON.parse(input.prompt.split('\n').at(-1));
      return { status: 'proposed', edits: [{ id: files[0].slots[0].id, code: 'let revision = 2 + 3\n' }] };
    }
  });
  return {
    ...f,
    requests,
    state,
    propose: () => proposeRepair(app, project, state, AbortSignal.timeout(20000), () => true, 100000)
  };
}

test('AU-32 a local fixture repair replays on the exact group without model access', async t => {
  const { app, project, tickets, propose, seen } = await linkedFixture(t);
  delete app.providers;
  const r = await propose();
  assert.equal(r.status, 'draft', r.message);
  assert.equal(r.calls, 0);
  assert.equal(r.dependency.remaining, 0);
  const result = await checkGroup(app, project, tickets, undefined, r);
  assert.ok(result.passed, result.message);
  assert.match(seen[0], /SAMPLE_ROW_UID: 'first'/);
  assert.match(seen[0], /'5': 'second'/);
  assert.match(seen[0], /\('1', '5'\)/);
  const path = join(tickets[1].workCopy.path, 'rows.py');
  const prior = await readFile(path, 'utf8');
  assert.match(prior, /'4': 'second'/);
  await writeFile(path, prior + '# changed\n');
  assert.equal((await checkGroup(app, project, tickets, undefined, r)).passed, false);
  assert.equal(seen.length, 1);
});

test('AU-32 ambiguous, test-owned and non-fixture references cannot trigger a rewrite', async t => {
  for (const options of [{ extra: "OTHER = '4'\n" }, { tests: true }, { table: 'LIVE_ROWS' }]) {
    const f = await linkedFixture(t, options);
    f.state.conflictRepair.localOnly = false;
    const r = await f.propose();
    assert.equal(r.status, 'blocked', r.message);
    assert.equal(r.dependency, undefined);
    assert.equal(f.requests.length, 0);
  }
});

test(
  'AU-32 local and model stages share the same renumbered Python and Swift inputs',
  { skip: process.platform !== 'darwin' },
  async t => {
    const { app, project, tickets, requests, state, propose } = await linkedFixture(t, { swift: true });
    const local = await propose();
    assert.equal(local.status, 'blocked', local.message);
    assert.equal(local.dependency?.remaining, 1, local.message);
    assert.equal(local.calls, 0);
    state.conflictRepair.localOnly = false;
    const r = await propose();
    assert.equal(r.status, 'draft', r.message);
    assert.equal(requests.length, 1);
    assert.equal(r.dependency.files.length, 2);
    assert.match(JSON.parse(requests[0].prompt.split('\n').at(-1)).files[0].slots[0].after, /uid == "5"/);
    let candidate;
    app.verificationOptions.commandImpl = async (_, { root }) => {
      candidate = await readFile(join(root, 'Rows.swift'), 'utf8');
      return { passed: true, exitCode: 0, log: '2 passed' };
    };
    const result = await checkGroup(app, project, tickets, undefined, r);
    assert.ok(result.passed, result.message);
    assert.match(candidate, /uid == "5"/);
    assert.match(await readFile(join(tickets[1].workCopy.path, 'Rows.swift'), 'utf8'), /uid == "4"/);
  }
);

test(
  'AU-32 a model cannot reintroduce the old identity or use the new one elsewhere',
  { skip: process.platform !== 'darwin' },
  async t => {
    const f = await linkedFixture(t, { swift: true });
    f.state.conflictRepair.localOnly = false;
    const provider = f.app.providers.get('codex');
    for (const id of ['4', '5']) {
      f.app.providers = {
        get: () => ({
          ...provider,
          run: async input => {
            const raw = await provider.run(input);
            raw.edits[0].code += 'let unmatched = "' + id + '"\n';
            return raw;
          }
        })
      };
      const r = await f.propose();
      assert.equal(r.calls, 1);
      assert.equal(r.status, 'blocked');
      assert.equal(r.message, 'A fixture reference changed during composition. No draft saved.');
      assert.equal(r.draft, undefined);
      assert.deepEqual(f.seen, []);
    }
  }
);

test('AU-32 an occupied number or a different selection order cannot redirect a fixture', async t => {
  const f = await linkedFixture(t, { extra: "SAMPLE_EXTRA = {'5': 'reserved'}\n" });
  const one = await f.propose();
  assert.equal(one.status, 'draft', one.message);
  assert.equal(one.dependency.to, '6');
  f.state.ticketIds.reverse();
  const two = await f.propose();
  assert.equal(two.status, 'draft', two.message);
  assert.deepEqual(two.dependency, one.dependency);
  const html = String(
    evidencePanel({ tickets: f.tickets, autopilot: [{ projectId: 'p', conflictRepair: two }] }, f.project, x => x)
  );
  assert.match(html, /Fixture ID 4 → 6/);
  assert.match(html, /0 model calls/);
});

async function functionFixture(t, name, base, versions, model = undefined, extra = {}) {
  const { proposeRepair } = await import('../lib/model-repair.mjs');
  const { createProviders } = await import('../lib/providers.mjs');
  const f = await fixture(t, name, base, versions, extra);
  f.project.folderAccess = { mode: 'read-write', path: f.project.path };
  f.app.queue.current = () => null;
  for (const ticket of f.tickets)
    ticket.phases[0].assignment = { provider: 'codex', model: 'fixture', effort: 'medium' };
  f.app.allowedProviders = () => ['codex'];
  const calls = [];
  f.app.providers = createProviders({
    codex: async input => {
      const request = JSON.parse(input.prompt.split('\n').at(-1)).files[0];
      calls.push(request);
      input.onEvent({ type: 'usage', usage: { input_tokens: 10, output_tokens: 5 } });
      return model(request);
    }
  });
  const state = {
    scoped: true,
    level: 'L4',
    runId: 'functions',
    ticketIds: f.tickets.map(t => t.id),
    conflictRepair: { status: 'requested', localOnly: !model }
  };
  return {
    ...f,
    state,
    calls,
    propose: () => proposeRepair(f.app, f.project, state, AbortSignal.timeout(20000), () => true, 150000)
  };
}

const pairedFunctionSource = (arg = '', a = '', b = '') => `def total(x${arg}):
    value = x
    # first operation
${a}    value *= 2
    # second operation
${b}    return value

def run(x, offset, bonus):
    return total(x${arg})
`;
test('AU-33 paired additions to parameters and arguments preserve both behaviours', async t => {
  const source = pairedFunctionSource;
  const f = await functionFixture(t, 'cost.py', source(), [
    source(', offset', '    value += offset\n'),
    source(', bonus', '', '    value += bonus\n')
  ]);
  const r = await f.propose();
  assert.equal(r.status, 'draft', r.message);
  assert.equal(r.functions[0].resolved, 2);
  assert.equal(r.calls, 0);
  const checked = await checkGroup(f.app, f.project, f.tickets, undefined, r);
  assert.ok(checked.passed, checked.message);
  const signature = f.seen[0].match(/def total\(([^)]+)\)/)[1];
  assert.deepEqual(signature.split(', ').sort(), ['bonus', 'offset', 'x']);
  assert.ok(f.seen[0].includes('return total(' + signature + ')'));
  assert.match(f.seen[0], /value \+= offset/);
  assert.match(f.seen[0], /value \+= bonus/);
});

test(
  'AU-33 the macOS sandbox exercises each contribution and the combined function',
  { skip: process.platform !== 'darwin' },
  async t => {
    const source = pairedFunctionSource;
    const f = await functionFixture(t, 'cost.py', source(), [
      source(', offset', '    value += offset\n'),
      source(', bonus', '', '    value += bonus\n')
    ]);
    delete f.app.verificationOptions.commandImpl;
    const suite = [
      'import runpy,unittest',
      "run = runpy.run_path('cost.py')['run']",
      'class Combined(unittest.TestCase):',
      '    def test_offset(self): self.assertEqual(run(2, 1, 0), 6)',
      '    def test_bonus(self): self.assertEqual(run(2, 0, 3), 7)',
      '    def test_both(self): self.assertEqual(run(2, 1, 3), 9)',
      'unittest.main()',
      ''
    ].join('\n');
    await writeFile(join(f.project.path, 'checks.py'), suite);
    f.project.testProfile.commands[0].argv = ['/usr/bin/python3', '-I', '-B', 'checks.py'];
    const r = await f.propose();
    assert.equal(r.status, 'draft', r.message);
    const result = await checkGroup(f.app, f.project, f.tickets, undefined, r);
    assert.ok(result.passed, result.message);
    assert.equal(result.checks[0].tests.count, 3);
  }
);

function movedSource(side) {
  const moved = side === 1,
    added = side === 2;
  return `def format_row(${moved ? 'data' : 'rows'}${added ? ', suffix' : ''}):
${moved ? '' : '    data = list(rows)\n'}    result = str(data)
    # output
${added ? '    result += suffix\n' : ''}    return result

def render(rows, suffix):
${moved ? '    data = list(rows)\n    label = format_row(data)\n' : ''}    # fixed caller
    marker = '>'
    return marker + ${moved ? 'label' : added ? 'format_row(rows, suffix)' : 'format_row(rows)'}
`;
}
test('AU-33 the exact conversion moved to a caller can share an added argument', async t => {
  const f = await functionFixture(t, 'cost.py', movedSource(0), [movedSource(1), movedSource(2)]);
  const r = await f.propose();
  assert.equal(r.status, 'draft', r.message);
  assert.equal(r.functions[0].caller, 'render');
  assert.ok((await checkGroup(f.app, f.project, f.tickets, undefined, r)).passed);
  assert.match(f.seen[0], /label = format_row\(data, suffix\)/);
  assert.match(f.seen[0], /def format_row\(data, suffix\)/);
  const html = String(
    evidencePanel({ tickets: f.tickets, autopilot: [{ projectId: 'p', conflictRepair: r }] }, f.project, x => x)
  );
  assert.match(html, /render → format_row/);
  await writeFile(join(f.tickets[1].workCopy.path, 'cost.py'), movedSource(2) + '# changed\n');
  assert.equal((await checkGroup(f.app, f.project, f.tickets, undefined, r)).passed, false);
});
test('AU-33 refuses ambiguous call targets, changed conversions and shadowed names', async t => {
  for (const change of [
    s => s + 'alias = format_row\n',
    s => s.replace('list(rows)', 'set(rows)'),
    s => s + 'def other(format_row): return format_row\n'
  ]) {
    const f = await functionFixture(t, 'cost.py', movedSource(0), [change(movedSource(1)), movedSource(2)]);
    const r = await f.propose();
    assert.equal(r.draft, undefined);
    assert.equal(r.functions, undefined);
    assert.equal(r.calls, 0);
  }
});

const swiftFunctions = side => `struct Export {
    func render() {
        let ready = true
        guard ready else { return }
        let title = "title"
        let text = "${['plain', 'small', 'bold'][side]}"
        let message = title + text
        // save
        self.save(message${side === 1 ? ', to: "small.png"' : ''})
    }

    private func save(_ value: String${side === 1 ? ', to file: String' : ''}) {
        // content
        let formatted = value
        ${['print(formatted)', 'print(formatted, file)', 'print(formatted, "bold.png")'][side]}
    }
}
`;
test(
  'AU-33 Swift keeps linked evidence paths and rejects wrong call labels',
  { skip: process.platform !== 'darwin' },
  async t => {
    for (const label of ['to', 'from', 'comment']) {
      const f = await functionFixture(
        t,
        'Export.swift',
        swiftFunctions(0),
        [swiftFunctions(1), swiftFunctions(2)],
        file => ({
          status: 'proposed',
          edits: file.slots.map(slot => ({
            id: slot.id,
            code:
              slot.linkedFunction?.sections[0] === slot.id
                ? '        let ready = true\n        guard ready else { return }\n        let title = "title"\n' +
                  '        let text = "small bold"\n        let message = title + text\n        self.save(message, ' +
                  (label === 'comment' ? 'to' : label) +
                  ': "small.png")\n'
                : label === 'comment'
                  ? '        print(formatted, file) // "bold.png"\n'
                  : '        print(formatted, file, "bold.png")\n'
          }))
        })
      );
      const r = await f.propose();
      assert.equal(r.functions?.[0].name, 'save', r.message);
      assert.equal(f.calls[0].slots.length, 2);
      assert.equal(f.calls[0].slots[0].wholeFunction.name, 'render');
      if (label !== 'to') assert.match(r.message, /Swift helper/);
      assert.equal(r.status, label === 'to' ? 'draft' : 'blocked', r.message);
      if (r.draft) {
        assert.ok((await checkGroup(f.app, f.project, f.tickets, undefined, r)).passed);
        assert.equal(f.seen[0].split('self.save(').length, 2);
      }
    }
  }
);

test('AU-33 splitting fixture lists preserves the owning dictionary and the ordered values', async t => {
  const { loadDraft } = await import('../lib/conflict-draft.mjs');
  const { verifyReferences } = await import('../lib/dependency-repair.mjs');
  const extra = "def smoke():\n    expected = {\n        'A': ['2'], 'B': ['3', '4'],\n    }\n";
  const f = await linkedFixture(t, { extra });
  const result = await f.propose();
  assert.equal(result.status, 'draft', result.message);
  assert.ok((await checkGroup(f.app, f.project, f.tickets, undefined, result)).passed);
  const { dependencies } = await loadDraft(f.app.dataDir, result.draft);
  const inspect = source =>
    verifyReferences(source, dependencies, dependencies.files[0], f.app.dataDir, AbortSignal.timeout(6000));
  const split = f.seen[0].replace(", 'B':", ",\n        'B':");
  assert.notEqual(split, f.seen[0]);
  assert.ok(await inspect(split));
  for (const edit of [
    split.replace('expected =', 'other ='),
    split.replace('smoke()', 'another()'),
    split.replace("'B':", "'C':"),
    split.replace("['3', '5']", "['5', '3']"),
    split.replace("['3', '5']", "['3', '4']"),
    split.replace("'B':", "# 'B':")
  ])
    assert.equal(await inspect(edit), false);
});

function stepFixture(side) {
  const extra = side === 1,
    added = side === 2;
  const order = ['begin', ...(extra ? ['red', 'blue'] : []), 'open', 'close', ...(added ? ['amber', 'green'] : [])];
  return `struct Steps {
    func advance(_ step: Int, _ attempts: Int) {
        let stage = ${added ? '[0, 4].contains(step)' : extra ? '[0, 2].contains(step)' : 'step == 0'} ? "preview" : "other"
        print(stage)
        switch step {
${order.map((name, index) => '        case ' + index + ':\n            print("' + name + '")\n').join('')}        default:
            return
        }
        self.advance(step+1, 0)
    }

    func finish() {
        print("continue")
${added ? '        advance(3, 0)\n' : ''}    }
}
`;
}
test(
  'AU-33 Swift renumbers a duplicate case suffix with its sole continuation and stage label',
  { skip: process.platform !== 'darwin' },
  async t => {
    const f = await functionFixture(t, 'Steps.swift', stepFixture(0), [stepFixture(1), stepFixture(2)]);
    const result = await f.propose();
    assert.equal(result.status, 'draft', result.message);
    assert.equal(result.calls, 0);
    assert.equal(result.functions[0].caller, 'finish');
    assert.ok((await checkGroup(f.app, f.project, f.tickets, undefined, result)).passed);
    assert.match(f.seen[0], /advance\(5, 0\)/);
    assert.match(f.seen[0], /\[0, 2, 6\].contains/);
    assert.deepEqual(
      [...f.seen[0].matchAll(/case (\d+):/g)].map(m => Number(m[1])),
      [0, 1, 2, 3, 4, 5, 6]
    );
    assert.match(f.seen[0], /case 5:\s+print\("amber"\)/);
    assert.match(f.seen[0], /case 3:\s+print\("open"\)/);
  }
);
test(
  'AU-33 ambiguous Swift continuations stop before any provider call',
  { skip: process.platform !== 'darwin' },
  async t => {
    const f = await functionFixture(
      t,
      'Steps.swift',
      stepFixture(0),
      [stepFixture(1), stepFixture(2).replace('advance(3, 0)', 'advance(3, 0)\n        advance(3, 0)')],
      () => ({ status: 'blocked', edits: [] })
    );
    const result = await f.propose();
    assert.equal(result.status, 'blocked', result.message);
    assert.equal(result.calls, 0);
    assert.equal(f.calls.length, 0);
  }
);

test(
  'AU-33 reconnects a unique stored property read and rejects shadowing',
  { skip: process.platform !== 'darwin' },
  async t => {
    for (const shadow of [false, true]) {
      function panel(side) {
        const add = side === 1,
          edit = side === 2;
        return [
          'func build(data: Value, expanded: Bool) -> Panel {',
          '    Panel(' +
            (edit ? 'data: data' : 'label: data.text') +
            ', ' +
            (add ? 'expanded: expanded, ' : '') +
            'active: true)',
          '}',
          '',
          'struct Panel {',
          edit ? '    let data: Value' : '    let label: String',
          ...(add ? ['    let expanded: Bool'] : []),
          '    let active: Bool',
          '    func show() -> Bool {',
          ...(add
            ? [
                ...(shadow ? ['        let data = other'] : []),
                '        let found = label.contains("hello")',
                '        return found && active'
              ]
            : ['        return active']),
          '    }',
          '}',
          '',
          'let version = ' + side,
          ''
        ].join('\n');
      }
      const f = await functionFixture(t, 'Panel.swift', panel(0), [panel(1), panel(2)], file => ({
        status: 'proposed',
        edits: file.slots.map(slot => ({ id: slot.id, code: 'let version = 2 + 1\n' }))
      }));
      const r = await f.propose();
      if (shadow) {
        assert.equal(r.status, 'blocked', r.message);
        assert.equal(f.calls.length, 0);
        continue;
      }
      assert.equal(r.status, 'draft', r.message);
      assert.equal(r.functions[0].receiver, 'data.text');
      const result = await checkGroup(f.app, f.project, f.tickets, undefined, r);
      assert.ok(result.passed, result.message);
      assert.match(f.seen[0], /data\.text\.contains/);
    }
  }
);

const wholeSource = (n, extra = '') => `def invoice(x):
    before = x + ${n}
    assert x >= 0
    rounded = round(before)
    after = rounded * ${n}
    return after

def other():
    return 17
${extra}`;
const combined = '    subtotal = x + 2 + 3\n    assert x >= 0\n    after = round(subtotal) * 2 * 3\n    return after\n';

test('AU-34 two disputes share one bounded Python body, including a refactor between them', async t => {
  const f = await functionFixture(t, 'cost.py', wholeSource(1), [wholeSource(2), wholeSource(3)], file => {
    const [slot] = file.slots;
    return { status: 'proposed', edits: [{ id: slot.id, code: combined }] };
  });
  const result = await f.propose();
  assert.equal(result.status, 'draft', result.message);
  assert.deepEqual(result.bodies, [{ path: 'cost.py', name: 'invoice', sections: 2 }]);
  assert.equal(result.replacements, 1);
  assert.equal(result.calls, 1);
  assert.equal(f.calls[0].slots.length, 1);
  const slot = f.calls[0].slots[0];
  assert.ok(slot.before.endsWith('def invoice(x):\n'));
  assert.ok(slot.after.includes('def other'));
  assert.equal(slot.left, wholeSource(2).split('\n\n')[0].slice('def invoice(x):\n'.length) + '\n');
  assert.equal(slot.wholeFunction.name, 'invoice');
  assert.equal(JSON.stringify(result).includes('subtotal'), false);
  assert.ok((await checkGroup(f.app, f.project, f.tickets, undefined, result)).passed);
  assert.equal(f.seen[0], 'def invoice(x):\n' + combined + '\ndef other():\n    return 17\n');
  const html = String(
    evidencePanel({ tickets: f.tickets, autopilot: [{ projectId: 'p', conflictRepair: result }] }, f.project, x => x)
  );
  assert.match(html, /Whole functions · invoice/);
  await writeFile(join(f.tickets[1].workCopy.path, 'cost.py'), wholeSource(3).replace('round(before)', 'before'));
  assert.equal((await checkGroup(f.app, f.project, f.tickets, undefined, result)).passed, false);
  assert.equal(f.seen.length, 1);
});
test('AU-34 rejects Python dedents, new declarations, lost checks and unmodified sides', async t => {
  for (const code of [
    combined + 'side_effect = True\n',
    combined + '    def injected(): pass\n',
    combined.replace('    assert x >= 0\n', ''),
    null
  ]) {
    const f = await functionFixture(t, 'cost.py', wholeSource(1), [wholeSource(2), wholeSource(3)], file => ({
      status: 'proposed',
      edits: file.slots.map(slot => ({ id: slot.id, code: code ?? slot.left }))
    }));
    const r = await f.propose();
    assert.equal(r.status, 'blocked', r.message);
    assert.equal(r.replacements, 1);
    assert.equal(r.draft, undefined);
    assert.deepEqual(f.seen, []);
  }
});

test(
  'AU-34 Swift keeps the parsed closing brace and neighbouring methods outside the proposal',
  { skip: process.platform !== 'darwin' },
  async t => {
    const swift = n => `struct Money {
    func total(_ x: Int) -> Int {
        let start = x + ${n}
        guard x > 0 else { return 0 }
        let base = start * 10
        let result = base + ${n}
        return result
    }
    func other() -> Int {
        return 17
    }
}
`;
    const replacement =
      '        let start = x + 5\n        guard x > 0 else { return 0 }\n        let result = start * 10 + 5\n        return result\n';
    for (const inject of [false, true]) {
      const f = await functionFixture(t, 'Money.swift', swift(1), [swift(2), swift(3)], file => ({
        status: 'proposed',
        edits: file.slots.map(slot => ({
          id: slot.id,
          code: replacement + (inject ? '    }\n    var unexpected: Int {\n        return 1\n' : '')
        }))
      }));
      const r = await f.propose();
      assert.equal(r.replacements, 1, r.message);
      assert.equal(r.status, inject ? 'blocked' : 'draft', r.message);
      if (inject) assert.match(r.message, /boundary/);
      else {
        assert.ok((await checkGroup(f.app, f.project, f.tickets, undefined, r)).passed);
        assert.ok(f.seen[0].includes(replacement + '    }\n    func other'));
      }
    }
  }
);

test('AU-34 oversized or decorated bodies keep the original narrow disputes', async t => {
  for (const transform of [
    source => '@logged\n' + source,
    source => source.replace('    before =', '    # ' + 'a'.repeat(8300) + '\n    before =')
  ]) {
    const source = n => transform(wholeSource(n));
    const f = await functionFixture(t, 'cost.py', source(1), [source(2), source(3)], () => ({
      status: 'blocked',
      edits: []
    }));
    const r = await f.propose();
    assert.equal(r.bodies, undefined);
    assert.equal(f.calls[0].slots.length, 2);
    assert.ok(f.calls[0].slots.every(s => !s.wholeFunction && s.before.length <= 800));
  }
});
test(
  'AU-34 combined Python body passes the configured macOS sandbox tests on a disposable copy',
  { skip: process.platform !== 'darwin' },
  async t => {
    const f = await functionFixture(t, 'cost.py', wholeSource(1), [wholeSource(2), wholeSource(3)], file => ({
      status: 'proposed',
      edits: [{ id: file.slots[0].id, code: combined }]
    }));
    delete f.app.verificationOptions.commandImpl;
    await writeFile(
      join(f.project.path, 'checks.py'),
      [
        'import runpy, unittest',
        "cost = runpy.run_path('cost.py')",
        'class Combined(unittest.TestCase):',
        "    def test_both(self): self.assertEqual(cost['invoice'](2),42)",
        "    def test_guard(self): self.assertRaises(AssertionError,cost['invoice'],-1)",
        "    def test_other(self): self.assertEqual(cost['other'](),17)",
        'unittest.main()',
        ''
      ].join('\n')
    );
    f.project.testProfile.commands[0].argv = ['/usr/bin/python3', '-I', '-B', 'checks.py'];
    const r = await f.propose();
    assert.equal(r.status, 'draft', r.message);
    const result = await checkGroup(f.app, f.project, f.tickets, undefined, r);
    assert.ok(result.passed, result.message);
    assert.equal(result.checks[0].tests.count, 3);
    assert.equal(await readFile(join(f.project.path, 'cost.py'), 'utf8'), wholeSource(1));
  }
);

const lookupSource = entries => `def price(key):
    return {'base': 1${entries}}.get(key, 0)
`;
const priceTests = `from cost import price

def test_prices():
    assert price('base') == 1
    assert price('small') == 2
    assert price('large') == 3
    assert price('unknown') == 0
`;
async function priceFixture(t, suites, model = undefined) {
  return functionFixture(
    t,
    'cost.py',
    lookupSource(''),
    [lookupSource(", 'small': 2"), lookupSource(", 'large': 3")],
    model,
    { 'test_cost.py': suites }
  );
}
test('AU-35 matching literal cases combine disjoint lookup additions locally and bind the test file', async t => {
  const f = await priceFixture(t, Array(3).fill(priceTests));
  const r = await f.propose();
  assert.equal(r.status, 'draft', r.message);
  assert.equal(r.calls, 0);
  assert.equal(r.expectations[0].resolved, 1);
  assert.equal(r.expectations[0].assertions, 4);
  assert.ok((await checkGroup(f.app, f.project, f.tickets, undefined, r)).passed);
  assert.match(f.seen[0], /'small': 2/);
  assert.match(f.seen[0], /'large': 3/);
  assert.equal(await readFile(join(f.project.path, 'test_cost.py'), 'utf8'), priceTests);
  await writeFile(join(f.tickets[0].workCopy.path, 'test_cost.py'), priceTests + '# changed\n');
  assert.equal((await checkGroup(f.app, f.project, f.tickets, undefined, r)).passed, false);
  assert.equal(f.seen.length, 1);
});

test('AU-35 contradictory cases, skipped tests and lost negative controls stop before model access', async t => {
  for (const [base, edit, reason] of [
    [priceTests, priceTests + "    assert price('small') == 4\n", 'incompatible'],
    [priceTests, priceTests.replace('def test', "@unittest.skip('later')\ndef test"), 'coverage'],
    [
      priceTests + "    self.assertNotIn('secret', value)\n",
      priceTests + "    self.assertIn('secret', value)\n",
      'coverage'
    ]
  ]) {
    const f = await priceFixture(t, [base, edit, base], () => assert.fail());
    const r = await f.propose();
    assert.equal(r.status, 'blocked', r.message);
    assert.equal(r.expectations[0].blocked, reason);
    assert.equal(f.calls.length, 0);
    assert.equal(r.draft, undefined);
  }
});
test('AU-35 rejects a verified lookup regression without sending the expected values to the provider', async t => {
  const suite = priceTests.replace("price('small') == 2", "price('small') == 923813");
  const f = await priceFixture(t, [suite, suite, suite], file => ({
    status: 'proposed',
    edits: [{ id: file.slots[0].id, code: "    return {'base': 1, 'small': 2, 'large': 3}.get(key, 0)\n" }]
  }));
  const r = await f.propose();
  assert.equal(r.status, 'blocked', r.message);
  assert.equal(r.expectations[0].blocked, 'regression');
  assert.equal(r.calls, 1);
  assert.ok(!JSON.stringify(f.calls).includes('923813'));
  assert.ok(!r.draft);
});
test('AU-35 changed tests cannot turn a combined run green by rewriting their own assertions', async t => {
  const f = await priceFixture(t, Array(3).fill(priceTests));
  const r = await f.propose();
  f.app.verificationOptions.commandImpl = async (_, { root }) => {
    await writeFile(join(root, 'test_cost.py'), 'assert True\n');
    return { passed: true, exitCode: 0, log: '3 passed' };
  };
  const result = await checkGroup(f.app, f.project, f.tickets, undefined, r);
  assert.equal(result.passed, false);
  assert.match(result.message, /changed/i);
});

test('AU-35 review separates likely spacing drift from restricted styles and keeps test contents local', async t => {
  const exact = `class Checks:
    def test_spacing(self):
        msg.set_content('<table cellpadding="8" border="0">private-fixture</table>', subtype='html')
        self.assertEqual(value,'<table border="0">private-fixture</table>')
    def test_policy(self):
        msg.set_content('<th style="font-size:30px">Item</th>', subtype='html')
        self.assertEqual(value,'<th>Item</th>')
    def test_unsafe(self):
        msg.set_content('<td style="font-size:calc(10px + 1vw); width:9999px">X</td>',subtype='html')
        self.assertEqual(value,'<td>X</td>')
        self.assertNotIn('secret-marker',value)
`;
  const positive = `class Checks:
    def test_layout(self):
        for expected in ('<table cellpadding="8">','<h1 style="font-size:22px">'):
            self.assertIn(expected,value)
`;
  const source = n => 'def render(x):\n    return x + ' + n + '\n';
  const f = await functionFixture(
    t,
    'render.py',
    source(0),
    [source(2), source(3)],
    file => ({
      status: 'proposed',
      edits: [{ id: file.slots[0].id, code: '    return x + 5\n' }]
    }),
    {
      'test_render.py': [
        'class Checks:\n    pass\n',
        exact + '    pass\n',
        'class Checks:\n    pass\n' + positive.split('\n').slice(1).join('\n')
      ]
    }
  );
  f.tickets[0].acceptance = 'Only border declarations from style attributes may survive.';
  const r = await f.propose();
  assert.equal(r.status, 'draft', r.message);
  const review = r.expectations[0];
  assert.deepEqual(
    review.findings.map(v => [v.fields, v.policy]),
    [
      [['cellpadding'], false],
      [['style.font-size'], true]
    ]
  );
  assert.ok(f.calls[0].slots[0].testConstraints.restrictedStyles);
  assert.doesNotMatch(
    JSON.stringify(f.calls),
    /private-fixture|secret-marker|test_render|test_spacing|test_layout|30px/
  );
  const html = String(
    evidencePanel({ tickets: f.tickets, autopilot: [{ projectId: 'p', conflictRepair: r }] }, f.project, x => x)
  );
  assert.match(html, /Review exact output/);
  assert.match(html, /Check acceptance criteria/);
  assert.doesNotMatch(html, /private-fixture|secret-marker/);
  assert.equal(f.seen.length, 0);
});
test('AU-35 untested additions stay unresolved and an unverifiable replacement cannot bypass literal checks', async t => {
  const missing = priceTests.replace("    assert price('large') == 3\n", '');
  const first = await priceFixture(t, Array(3).fill(missing));
  const pending = await first.propose();
  assert.equal(pending.status, 'blocked');
  assert.equal(pending.expectations[0].resolved, 0);
  const second = await priceFixture(t, Array(3).fill(missing), file => ({
    status: 'proposed',
    edits: [{ id: file.slots[0].id, code: '    return 17\n' }]
  }));
  const r = await second.propose();
  assert.equal(r.expectations[0].blocked, 'unverified');
  assert.equal(r.draft, undefined);
});
test(
  'AU-35 the macOS sandbox verifies both lookup contributions and the unchanged fallback',
  { skip: process.platform !== 'darwin' },
  async t => {
    const suite =
      priceTests
        .replace('from cost import price', 'import sys, unittest\nsys.path.insert(0, ".")\nfrom cost import price')
        .replace('def test_prices():', 'class Checks(unittest.TestCase):\n def test_prices(self):') +
      '\nunittest.main()\n';
    const f = await priceFixture(t, Array(3).fill(suite));
    delete f.app.verificationOptions.commandImpl;
    f.project.testProfile.commands[0].argv = ['/usr/bin/python3', '-I', '-B', 'test_cost.py'];
    const r = await f.propose();
    assert.equal(r.status, 'draft', r.message);
    assert.equal(r.calls, 0);
    const check = await checkGroup(f.app, f.project, f.tickets, undefined, r);
    assert.ok(check.passed, check.message);
    assert.equal(check.checks[0].tests.count, 1);
  }
);

test('AU-36 allow only configured offline tests and one unit suite', async () => {
  const { heldTests } = await import('../lib/held-draft.mjs');
  const { recoveryAllowed } = await import('../lib/mission-budget.mjs');
  assert.equal(recoveryAllowed({ heldOnly: true, status: 'running', ticketIds: ['one'] }, {}, 'two', []), false);
  const suite = ['/usr/bin/python3', '-B', '-m', 'unittest', '-v'];
  const command = argv => ({ name: 'Unit', kind: 'test', argv });
  const profile = { version: 1, enabled: true, commands: [command(suite), { ...command(['build']), kind: 'build' }] };
  const checks = () => heldTests({ testProfile: profile }, ['t']);
  assert.equal(checks().length, 1);
  for (const args of [
    suite,
    ['sh', '-c', 'true'],
    [...suite, 'other'],
    ['/usr/bin/python3', '-B', '../outside.py', '--demo-smoke']
  ]) {
    profile.commands.push(command(args));
    assert.equal(checks(), undefined);
    profile.commands.pop();
  }
  profile.enabled = false;
  assert.equal(checks(), undefined);
});

test(
  'AU-36 a failed held draft gets one function correction and the same tests with no acceptance',
  { skip: process.platform !== 'darwin' },
  async t => {
    const suite = `import unittest
from cost import invoice
class TestInvoice(unittest.TestCase):
    def test_rounding(self):
        self.assertEqual(invoice(2), 43)
`;
    const f = await functionFixture(
      t,
      'cost.py',
      wholeSource(1),
      [wholeSource(2), wholeSource(3)],
      file => {
        const [slot] = file.slots;
        return {
          status: 'proposed',
          edits: [{ id: slot.id, code: slot.failedCheck ? combined.replace('* 2 * 3', '* 2 * 3 + 1') : combined }]
        };
      },
      { 'test_cost.py': [suite, suite, suite] }
    );
    f.project.testProfile.commands[0].argv = ['/usr/bin/python3', '-B', '-m', 'unittest', '-v'];
    const first = await f.propose();
    assert.equal(first.status, 'draft', first.message);
    assert.equal(first.heldChecks, undefined);
    const held = { draft: first.draft, runId: f.state.runId, fingerprint: first.fingerprint };
    f.state.runId = 'check';
    f.state.conflictRepair = { status: 'requested', localOnly: true, held };
    const report = await f.propose();
    assert.equal(report.heldChecks?.before.results[0].failed, 1, report.message);
    assert.equal(report.calls, 0);
    f.state.conflictRepair.localOnly = false;
    const result = await f.propose();
    assert.equal(result.heldChecks?.after?.passed, true, JSON.stringify(result));
    assert.equal(result.calls, 1);
    assert.equal(result.heldChecks.after.count, 1);
    assert.notEqual(result.draft, first.draft);
    assert.equal(f.calls[1].slots[0].previousCandidate, combined);
    assert.doesNotMatch(JSON.stringify(f.calls[1]), /test_rounding|43\)/);
    assert.equal(await readFile(join(f.project.path, 'cost.py'), 'utf8'), wholeSource(1));
    assert.equal(f.seen.length, 0);
    f.state.conflictRepair.held = { draft: result.draft, runId: 'check', fingerprint: result.fingerprint };
    const again = await f.propose();
    assert.equal(again.heldChecks?.before.passed, true, again.message);
    assert.equal(again.calls, 0);
    held.fingerprint = '0'.repeat(64);
    f.state.conflictRepair.held = held;
    const stale = await f.propose();
    assert.equal(stale.status, 'blocked');
    assert.equal(stale.calls, 0);
  }
);

test(
  'AU-36 held sandbox denies external reads, network and source writes',
  { skip: process.platform !== 'darwin' },
  async t => {
    const { heldCommand } = await import('../lib/verification.mjs');
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'peyton-held-test-')));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const root = join(dir, 'copy');
    await mkdir(root);
    await writeFile(join(dir, 'private'), 'sentinel');
    const probe = `import os,socket
assert not any(k.endswith('TOKEN') for k in os.environ)
for check in (lambda:open('../private').read(),lambda:open('change','w'),lambda:socket.socket().bind(('127.0.0.1',0))):
    try: check()
    except PermissionError: pass
    else: raise AssertionError('missing sandbox restriction')
`;
    const r = await heldCommand(['/usr/bin/python3', '-B', '-c', probe], {
      root,
      output: join(dir, 'out'),
      signal: AbortSignal.timeout(10000)
    });
    assert.equal(r.passed, true, r.log);
  }
);

test('AU-37 local rules keep disjoint edits and leave conflicting values unresolved', async t => {
  const { planSections } = await import('../lib/section-repair.mjs');
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'peyton-sections-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const signal = AbortSignal.timeout(10000);
  const check = async (base, left, right, prev, next, swift = false) => {
    const path = swift ? 'Panel.swift' : 'items.py';
    const slots = [{ index: 0, base, left, right }];
    const parts = new Map([[path, { inputs: [base, left, right].map(v => prev + v + next), pieces: [prev, next] }]]);
    const [plan] = await planSections([{ path, slots }], parts, dir, signal);
    return plan?.fixed[0].code;
  };
  const prev = 'DATA = """\n',
    next = '"""\n';
  assert.equal(await check('<a>\n<b>\n', '<x>\n<b>\n', '<a>\n<y>\n', prev, next), '<x>\n<y>\n');
  assert.equal(await check('<a>\n', '<x>\n', '<y>\n', prev, next), undefined);
  assert.equal(await check('', 'FIRST = 1\n', 'SECOND = 2\n', '', ''), 'FIRST = 1\n\nSECOND = 2\n');
  assert.equal(await check('', 'FIRST = 1\n', 'SECOND = FIRST\n', '', ''), undefined);
  assert.equal(
    await check("    'a', 'b'))\n", "    'x', 'b'))\n", "    'a', 'b', 'c'))\n", 'all(x for x in (\n', ''),
    "    'x',\n    'b',\n    'c'))\n"
  );
  const css = '  h1 { color: red; }\n',
    newCss = '  .head { color: blue; }\n',
    binding = '  \\(rules)\n';
  assert.equal(
    await check(css, newCss, css + binding, 'let rules = value\nlet page = """\n', '  </style>\n', true),
    newCss + binding
  );
  assert.equal(await check(css, newCss, css + binding, '', '  </style>\n', true), undefined);
  const guard = '  guard check("one"),\n',
    changed = '  guard check("new"),\n',
    extra = '  check("other"),\n';
  assert.equal(
    await check(guard, changed, guard + extra, '', '  check("last") else { return }', true),
    changed + extra
  );
});

test('AU-109 combines independent top-level Python imports without dropping either addition', async t => {
  const base = 'from contextlib import ExitStack, suppress\n';
  const left = 'from contextlib import ExitStack, closing, suppress\n';
  const { run, seen } = await fixture(t, 'logic.py', base, [left, base + 'from dataclasses import dataclass\n']);
  const result = await run();
  assert.ok(result.passed, result.message);
  assert.deepEqual(result.resolution.files[0].semantic.rules, ['imports']);
  assert.equal(seen[0], left + 'from dataclasses import dataclass\n');
  for (const other of [
    'from dataclasses import dataclass as record',
    'from shared import closing',
    'from shared import *'
  ]) {
    const hold = await fixture(t, 'logic.py', base, [left, base + other + '\n']);
    assert.equal((await hold.run()).passed, false, other);
  }
});
