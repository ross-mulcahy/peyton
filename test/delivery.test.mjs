import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, writeFile, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryWorkspace } from './temporary-workspace.mjs';
import { createStore } from '../lib/store.mjs';
import { createWorkspace } from '../lib/ticket-workspace.mjs';
import { createRoutines, nextDue } from '../lib/routines.mjs';
import { previewFiles } from '../lib/preview.mjs';
import { checkIntegration, checkProject } from '../lib/integration.mjs';
import { delivery, consequence, currentDecisions, needsReview } from '../public/delivery.js';
import { knowledge } from '../public/project-library.js';
import { previewMarkup } from '../public/preview.js';

const project = { id: 'p', workspace: 'work', name: 'Example', decisions: [] };
const ticket = {
  id: 't',
  projectId: 'p',
  revision: 1,
  workspace: 'work',
  status: 'review',
  title: 'Feature',
  phases: [{ name: 'Build', status: 'completed' }],
  questions: [],
  dependencies: []
};
const at = '2026-03-01T10:00:00.000Z';
const data = { projects: [project], tickets: [ticket], queue: [], runs: [] };
const folder = t => temporaryWorkspace(t, 'peyton-delivery-');

test('DL-01: a briefing scopes events and decisions and never counts a blocked report as acceptance', () => {
  const question = {
    ...ticket,
    status: 'in_progress',
    questions: [{ question: 'Which colour?' }],
    phases: [{ name: 'Build', status: 'pending' }]
  };
  const run = {
    id: 'r',
    type: 'execute',
    projectId: 'p',
    ticketId: 't',
    status: 'succeeded',
    endedAt: at,
    result: { outcome: 'completed' }
  };
  const state = {
    ...data,
    tickets: [question, { ...ticket, id: 'other', workspace: 'personal', projectId: 'x' }],
    runs: [run, { ...run, result: { outcome: 'blocked' } }, { ...run, projectId: 'x', ticketId: 'other' }]
  };
  const brief = delivery(state, 'work', '');
  assert.equal(brief.progress[0].accepted, 0);
  assert.equal(brief.events.length, 1);
  assert.equal(brief.decisions.length, 1);
  assert.match(
    consequence(question, brief.decisions[0].step, { ...data, queueSettings: { paused: true } }),
    /stays paused/
  );
  assert.equal(delivery(state, 'work', at).events.length, 0);
});

test('DL-04: old and replaced knowledge stays separate from current decisions, and is escaped', () => {
  const p = {
    ...project,
    decisions: [
      { id: 'a', text: 'former', createdAt: at },
      { id: 'b', supersedes: 'a', text: '<script>', createdAt: at }
    ]
  };
  assert.deepEqual(
    currentDecisions(p).map(d => d.id),
    ['b']
  );
  assert.ok(needsReview(p.decisions[1], Date.parse(at) + 90 * 86400000));
  const markup = String(knowledge(p, data, x => x));
  assert.match(markup, /&lt;script&gt;/);
  assert.doesNotMatch(markup, /<script>/);
});

test('DL-05: routines issue one report after downtime, keep history and respect disable', async t => {
  const { dir, cleanup } = await folder(t);
  const store = createStore(dir);
  cleanup.defer(() => store.close());
  store.put('projects', project);
  const updates = [];
  const routines = createRoutines({ store, snapshot: () => data, notifyUpdate: n => updates.push(n) });
  cleanup.defer(routines.close);
  const fields = { kind: 'brief', enabled: true, cadence: 'weekly', hour: 8 };
  const r = routines.save('p', fields);
  const late = new Date(Date.parse(r.nextAt) + 22 * 86400000).toISOString();
  routines.tick(late);
  routines.tick(late);
  assert.equal(updates.length, 1);
  assert.equal(new Date(nextDue('weekly', 8, late)).getDay(), 1);
  assert.equal(new Date(nextDue('daily', 8, late)).getHours(), 8);
  assert.equal(routines.save('p', { ...fields, enabled: false }).history.length, 1);
  routines.tick(late);
  assert.equal(updates.length, 1);
  assert.throws(() => routines.save('p', { ...fields, hour: 24 }));
  assert.throws(() => routines.save('p', { ...fields, kind: 'execute' }));
});

test('DL-03: static previews freeze checked bytes only and refuse changed assets', async t => {
  const { dir: path } = await folder(t);
  await writeFile(join(path, 'index.html'), 'hello');
  await writeFile(join(path, 'other.html'), 'private');
  const p = { path, testProfile: { sources: ['index.html'], targets: [], browser: { webRoot: '.' } } };
  const run = {
    report: {
      source: { files: [{ path: 'index.html', sha256: createHash('sha256').update('hello').digest('hex') }] },
      targets: { files: [] }
    }
  };
  const assets = await previewFiles(p, run);
  assert.deepEqual([...assets.keys()], ['/index.html']);
  await writeFile(join(path, 'index.html'), 'changed');
  assert.equal(assets.get('/index.html').body.toString(), 'hello');
  await assert.rejects(previewFiles(p, run), /changed/);
});

test('DL-03: only paired, explicitly scoped screens in this revision are compared', () => {
  const run = {
    type: 'verification',
    id: 'r',
    ticketId: 't',
    revision: 1,
    provider: 'local',
    context: { project: { testProfile: { ticketIds: ['t'] } }, ticket },
    artifacts: [{ id: 'shot', media: 'image', path: 'verification/browser-desktop-1.png' }],
    report: { passed: true }
  };
  const view = second => String(previewMarkup(ticket, project, [run, second], null, () => at));
  assert.match(view({ ...run, id: 'other' }), /Compare attempts/);
  assert.doesNotMatch(view({ ...run, revision: 2 }), /Compare attempts/);
  assert.doesNotMatch(view({ ...run, context: {} }), /Compare attempts/);
});

test('DL-02: different-file incompatibility fails on the latest combined copy without touching the project', async t => {
  const { dir } = await folder(t),
    path = join(dir, 'project'),
    dataDir = join(dir, 'data');
  await mkdir(path);
  const write = (root, file, value) => writeFile(join(root, file), value);
  await write(path, 'a', 'old');
  await write(path, 'b', 'old');
  const copy = await createWorkspace({ folder: path, dataDir, projectId: 'p', ticketId: 't' });
  await write(copy.path, 'a', 'new');
  await write(path, 'b', 'new');
  const p = {
    ...project,
    path,
    integration: true,
    testProfile: {
      version: 1,
      enabled: true,
      sources: ['a', 'b'],
      commands: [{ kind: 'test', name: 'Compatibility', argv: ['test'] }]
    }
  };
  const item = { ...ticket, workCopy: { ...copy, status: 'active', folder: path } };
  const results = [];
  const app = {
    dataDir,
    hasActive: () => false,
    queue: { preferences: () => ({}) },
    maintain: fn => fn(),
    store: {
      get: () => item,
      all: () => [item],
      put: (_, row) => {
        results.push(row);
        return row;
      }
    },
    projectPath: async x => x,
    verificationOptions: {
      commandImpl: async (_, { root }) => {
        const read = name => readFile(join(root, name), 'utf8');
        const passed = !((await read('a')) === 'new' && (await read('b')) === 'new');
        return { passed, log: '1 test', exitCode: passed ? 0 : 1 };
      }
    }
  };
  await assert.rejects(checkIntegration(app, p, item), /Compatibility/);
  assert.equal(results.at(-1).passed, false);
  assert.equal(await readFile(join(path, 'a'), 'utf8'), 'old');
  await write(path, 'b', 'fixed');
  const [checked] = await checkProject(app, p, ['t']);
  assert.equal(checked.passed, true);
  await write(path, 'a', 'owner');
  await assert.rejects(checkIntegration(app, p, item), /conflict/);
  assert.equal(await readFile(join(path, 'a'), 'utf8'), 'owner');
  await assert.rejects(checkProject(app, p, ['t', 't']), /different tickets/);
});

test('DL-01: an autopilot stop groups ordinary pauses without hiding a question', () => {
  const one = { ...ticket, status: 'ready', phases: [{ name: 'Build', status: 'pending' }] };
  const two = { ...one, id: 'two', questions: [{ question: 'Choose?', answer: '' }] };
  const queue = [one, two].map(t => ({
    ticketId: t.id,
    status: 'paused',
    reason: 'Project autopilot stopped. Start it again to continue.',
    autopilotPaused: true
  }));
  const brief = delivery(
    { ...data, tickets: [one, two], queue, autopilot: [{ projectId: 'p', status: 'stopped' }] },
    'work',
    ''
  );
  assert.equal(brief.progress[0].held, 1);
  assert.deepEqual(
    brief.decisions.map(d => d.ticket.id),
    ['two']
  );
});

test('DL-02: acceptance reruns checks after a successful batch and refuses newly incompatible files', async t => {
  const { createApp } = await import('../server.mjs');
  const { dir, cleanup } = await folder(t),
    path = join(dir, 'project'),
    dataDir = join(dir, 'workspace');
  await mkdir(path);
  const write = (folder, file, value) => writeFile(join(folder, file), value);
  await write(path, 'a', 'original');
  await write(path, 'b', 'compatible');
  let calls = 0;
  const app = createApp({
    dataDir,
    checkCodex: async () => ({ available: false }),
    connectionOptions: { env: {} },
    getModels: async () => [],
    verificationOptions: {
      commandImpl: async (_, { root }) => {
        calls++;
        const passed = (await readFile(join(root, 'b'), 'utf8')) === 'compatible';
        return { passed, log: '1 test', exitCode: passed ? 0 : 1 };
      }
    }
  });
  cleanup.defer(() => app.close());
  t.after(async () => {
    assert.equal(app.server.listening, false);
    // Shutdown writes a final diagnostic. The workspace must stay gone after that write.
    await assert.rejects(stat(dir), { code: 'ENOENT' });
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + app.server.address().port;
  const { csrf } = await (await fetch(url + '/api/state')).json();
  async function post(route, body) {
    const res = await fetch(url + '/api/' + route, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Peyton-Token': csrf },
      body: JSON.stringify(body)
    });
    const result = await res.json();
    if (!res.ok) throw Error(result.error);
    return result;
  }
  const p = await post('projects', {
    name: 'Isolated',
    workspace: 'work',
    path,
    isolation: 'ticket',
    integration: true,
    folderAccess: 'read-write',
    testProfile: {
      version: 1,
      sources: ['a', 'b'],
      commands: [{ name: 'Compatibility', kind: 'test', argv: ['test'] }]
    }
  });
  const item = app.store.newTicket(p, { title: 'First' });
  const copy = await createWorkspace({ folder: path, dataDir, projectId: p.id, ticketId: item.id });
  await write(copy.path, 'a', 'delivered');
  app.store.put('tickets', {
    ...item,
    status: 'review',
    phases: item.phases.map(p => ({ ...p, status: 'completed' })),
    workCopy: { ...copy, status: 'active', folder: path }
  });
  const body = { decision: 'accept', revision: item.revision, expectedUpdatedAt: item.updatedAt };
  const route = 'tickets/' + item.id + '/review';
  const [check] = await post('projects/' + p.id + '/integration', { ticketIds: [item.id] });
  assert.equal(check.passed, true, check.message);
  await write(path, 'b', 'incompatible');
  await assert.rejects(post(route, body), /Integration failed/);
  assert.equal(await readFile(join(path, 'a'), 'utf8'), 'original');
  assert.equal(app.store.get('tickets', item.id).status, 'review');
  await write(path, 'b', 'compatible');
  assert.equal((await post(route, body)).status, 'done');
  assert.equal(await readFile(join(path, 'a'), 'utf8'), 'delivered');
  assert.equal(calls, 3);
});

test('AU-28 combined integration finds failures across otherwise passing copies, rejects overlap and rechecks every input', async t => {
  const { compatibleReviews, currentGroup } = await import('../lib/integration-group.mjs');
  const { dir } = await folder(t),
    path = join(dir, 'project'),
    dataDir = join(dir, 'data');
  await mkdir(path);
  for (const name of ['a', 'b']) await writeFile(join(path, name), 'old');
  const p = {
    ...project,
    path,
    isolation: 'ticket',
    integration: true,
    updatedAt: at,
    testProfile: {
      version: 1,
      enabled: true,
      sources: ['a', 'b'],
      commands: [{ kind: 'test', name: 'Compatibility', argv: ['test'] }]
    }
  };
  const tickets = [];
  for (const name of ['a', 'b']) {
    const copy = await createWorkspace({ folder: path, dataDir, projectId: p.id, ticketId: name });
    await writeFile(join(copy.path, name), 'new');
    tickets.push({
      ...ticket,
      id: name,
      title: name,
      updatedAt: at,
      workCopy: { ...copy, status: 'active', folder: path }
    });
  }
  const results = [],
    calls = [];
  let drift = false;
  const app = {
    dataDir,
    hasActive: () => false,
    queue: { preferences: () => ({}) },
    maintain: fn => fn(),
    store: {
      get: (k, id) => (k === 'projects' ? p : tickets.find(t => t.id === id)),
      all: () => tickets,
      put: (_, row) => {
        results.push(row);
        return row;
      }
    },
    projectPath: async x => x,
    verificationOptions: {
      commandImpl: async (_, { root }) => {
        const pair = await Promise.all(['a', 'b'].map(n => readFile(join(root, n), 'utf8')));
        calls.push(pair.join(','));
        if (drift && pair.join(',') === 'new,fixed') await writeFile(join(tickets[1].workCopy.path, 'b'), 'late');
        const passed = pair.join(',') !== 'new,new';
        return {
          passed,
          exitCode: passed ? 0 : 1,
          log: passed ? '1 test' : 'AssertionError: 1 failed',
          error: passed ? '' : 'AssertionError'
        };
      }
    }
  };
  const ids = ['a', 'b'];
  const res = await checkProject(app, p, ids);
  assert.deepEqual(
    res.map(r => r.passed),
    [true, true, false]
  );
  assert.deepEqual(calls, ['new,old', 'old,new', 'new,new', 'new,old', 'old,new']);
  assert.equal(res.at(-1).probes.length, 2);
  assert.equal(await readFile(join(path, 'a'), 'utf8'), 'old');
  await writeFile(join(tickets[1].workCopy.path, 'b'), 'fixed');
  const pass = (await checkProject(app, p, ids)).at(-1);
  assert.ok(pass.passed, pass.message);
  assert.equal(pass.inputs.length, 2);
  assert.ok(currentGroup(pass, p, tickets));
  assert.equal(currentGroup(pass, p, [{ ...tickets[0], revision: 2 }, tickets[1]]), false);
  drift = true;
  assert.match((await checkProject(app, p, ids)).at(-1).message, /changed/);
  await writeFile(join(tickets[1].workCopy.path, 'a'), 'other');
  assert.match((await checkProject(app, p, ids)).at(-1).message, /overlap/);
  tickets[1].dependencies = ['a'];
  assert.deepEqual(compatibleReviews(p, [tickets[1]], tickets), []);
  assert.deepEqual(
    compatibleReviews(p, tickets.slice().reverse(), tickets).map(t => t.id),
    ids
  );
  tickets[0].questions = [{ answer: '' }];
  assert.deepEqual(compatibleReviews(p, tickets, tickets), []);
});
