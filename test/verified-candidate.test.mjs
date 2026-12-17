import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryWorkspace } from './temporary-workspace.mjs';
import { createWorkspace } from '../lib/ticket-workspace.mjs';
import { collectSource } from '../lib/source-repository.mjs';
import { candidateMembers, retainCandidate } from '../lib/verified-candidate.mjs';
import { checkGroup, candidateBundle } from '../lib/integration-group.mjs';
import { createOutcomeChecks } from '../lib/outcome-autopilot.mjs';
import { outcomeScope } from '../lib/mission-budget.mjs';
import { evidencePanel } from '../public/evidence-panel.js';

async function setup(t) {
  const { dir } = await temporaryWorkspace(t, 'peyton-candidate-');
  const path = join(dir, 'project'),
    dataDir = join(dir, 'data');
  await mkdir(path);
  await mkdir(dataDir, { recursive: true });
  await writeFile(join(path, 'lib.py'), 'base');
  const project = {
    id: 'p',
    workspace: 'personal',
    autonomy: 'L4',
    integration: true,
    isolation: 'ticket',
    path,
    updatedAt: 'now',
    testProfile: {
      version: 1,
      enabled: true,
      sources: ['lib.py'],
      targets: ['lib.py'],
      commands: [{ kind: 'test', name: 'Tests', argv: ['test'] }]
    }
  };
  const tickets = [],
    runs = [],
    settings = new Map(),
    seen = [];
  for (const id of ['parent', 'child']) {
    const copy = await createWorkspace({
      dataDir,
      folder: path,
      source: tickets[0]?.workCopy.path ?? path,
      projectId: 'p',
      ticketId: id
    });
    await writeFile(join(copy.path, 'lib.py'), id === 'parent' ? 'parent' : 'parent + child');
    const verified = { revision: 1, buildRunId: id + '-edit', checksRunId: id + '-test', reviewRunId: id + '-review' };
    const common = { revision: 1, ticketId: id, projectId: 'p', status: 'succeeded' };
    runs.push(
      { ...common, id: verified.buildRunId, type: 'execute', activityLedger: { files: ['lib.py'] } },
      { ...common, id: verified.checksRunId, type: 'verification', report: { passed: true } },
      { ...common, id: verified.reviewRunId, type: 'review', review: { verdict: 'approve' } }
    );
    tickets.push({
      id,
      revision: 1,
      updatedAt: 'now',
      workspace: 'personal',
      projectId: 'p',
      title: id,
      status: 'review',
      verified,
      phases: [{ status: 'completed' }],
      questions: [],
      dependencies: tickets.map(t => t.id),
      workCopy: { ...copy, status: 'active', folder: path }
    });
  }
  const store = {
    all: key => (key === 'tickets' ? tickets : key === 'runs' ? runs : [...settings.values()]),
    where: (table, k, v) => store.all(table).filter(t => t[k] === v),
    get: (table, id) =>
      table === 'projects'
        ? project
        : table === 'local_settings'
          ? settings.get(id)
          : store.all(table).find(t => t.id === id),
    put: (_, row) => {
      settings.set(row.id, row);
      return row;
    }
  };
  const app = {
    store,
    dataDir,
    projectPath: async x => x,
    queue: { preferences: () => ({}), current: () => null },
    hasActive: () => false,
    maintain: async fn => fn(),
    verificationOptions: {
      buildStore: store,
      commandImpl: async (_, { root }) => {
        seen.push(await readFile(join(root, 'lib.py'), 'utf8'));
        return { passed: true, exitCode: 0, log: '1 passed', error: '' };
      }
    },
    sourceControl: {
      assertReviewed: async () => {},
      candidate: (_, root) => collectSource(root, null),
      integration: async () => {
        seen.push('promoted');
      }
    }
  };
  return { app, project, tickets, runs, seen };
}
test('a scoped dependent checks the reviewed chain once without dispatch, promotion or acceptance', async t => {
  const { app, project, tickets, seen } = await setup(t);
  const state = {
    status: 'running',
    projectId: 'p',
    level: 'L4',
    scope: outcomeScope(project),
    ticketIds: ['child'],
    scoped: true,
    checks: [],
    startedAt: new Date().toISOString(),
    limits: { maxMinutes: 5 },
    runId: 'test'
  };
  const done = Promise.withResolvers();
  const outcome = createOutcomeChecks(
    app,
    () => state,
    (_, patch) => Object.assign(state, patch),
    done.resolve,
    Date.now
  );
  assert.equal(outcome.advance(state, project, tickets, []), true);
  await done.promise;
  const check = state.checks[0];
  assert.equal(check.status, 'passed', check.message);
  assert.deepEqual(check.ticketIds, ['parent', 'child']);
  assert.equal(check.candidate, true);
  assert.equal(outcome.advance(state, project, tickets, []), false);
  assert.deepEqual(state.ticketIds, ['child']);
  assert.deepEqual(seen, ['parent + child']);
  assert.equal(await readFile(join(project.path, 'lib.py'), 'utf8'), 'base');
  assert.ok(tickets.every(t => t.status === 'review'));
});
test('candidate excludes changed evidence, cycles, owner holds and unrelated copies', async t => {
  const { app, project, tickets, runs } = await setup(t);
  const select = () => candidateMembers(app, project, tickets[1], tickets).map(t => t.id);
  tickets.push({ ...tickets[0], id: 'other' });
  assert.deepEqual(select(), ['parent', 'child']);
  const original = tickets[0];
  for (const patch of [
    { verified: null },
    { dependencies: ['child'] },
    { questions: [{ answer: '' }] },
    { revision: 2 },
    { condition: 'pending' },
    { deletedAt: 'now' },
    { workspace: 'other' }
  ]) {
    tickets[0] = { ...original, ...patch };
    assert.deepEqual(select(), []);
  }
  tickets[0] = original;
  runs[2].review.verdict = 'changes_requested';
  assert.deepEqual(select(), []);
});
test('changed starting files and stale Git receipts stop a candidate before testing', async t => {
  const { app, project, tickets, seen } = await setup(t);
  const run = () => checkGroup(app, project, tickets, undefined, undefined, true);
  await writeFile(join(tickets[0].workCopy.path, 'lib.py'), 'different');
  assert.match((await run()).message, /starting files/);
  app.sourceControl.assertReviewed = async () => {
    throw Object.assign(Error('Changed branch'), { status: 409 });
  };
  assert.match((await run()).message, /Changed branch/);
  assert.deepEqual(seen, []);
});
test('the saved app is bound to the reviewed inputs and checked before Finder reveal', async t => {
  const { app, project, tickets } = await setup(t);
  const receipt = await checkGroup(app, project, tickets, undefined, undefined, true);
  assert.ok(receipt.passed, receipt.message);
  const appDir = join(project.path, 'build', 'Shop.app');
  await mkdir(appDir, { recursive: true });
  await writeFile(join(appDir, 'file'), 'test');
  const profile = { testProfile: { native: { executable: 'build/Shop.app/Contents/MacOS/Shop' } } };
  receipt.bundle = await retainCandidate(app.dataDir, project.path, profile, {
    checks: [{ kind: 'native-smoke', passed: true, nativeBuild: '5' }]
  });
  const get = () => candidateBundle(app, 'p', receipt.bundle.key);
  const result = await get();
  assert.match(
    String(evidencePanel({ tickets, groups: [receipt] }, project, x => x)),
    /data-action="reveal-candidate".*Show Build 5 in Finder/
  );
  await writeFile(join(result, 'file'), 'tampered');
  await assert.rejects(get, /bundle changed/);
  await writeFile(join(result, 'file'), 'test');
  tickets[0].updatedAt = 'later';
  await assert.rejects(get, /inputs changed/);
});
