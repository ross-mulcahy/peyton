import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile, symlink, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryWorkspace } from './temporary-workspace.mjs';
import { createWorkspace } from '../lib/ticket-workspace.mjs';
import { isolateCompilerCaches } from '../lib/compiler-cache.mjs';
import { nextUnit, measureUnit, unitPrompt } from '../lib/implementation-unit.mjs';
import { unitAllowance, missionTokens } from '../lib/mission-budget.mjs';
import { discoveryLimit } from '../lib/build-steps.mjs';

const project = {
  id: 'p',
  localWorkers: true,
  isolation: 'ticket',
  projectFolder: '/original',
  path: '/tree',
  testProfile: { enabled: true }
};
const ticket = {
  id: 'a',
  revision: 2,
  workCopy: { status: 'active', path: '/tree' },
  acceptance: '1) Store rows 2) Find rows 3) Replace them 4) Purge rows 5) Offline 6) Smoke'
};
const phase = { id: 'build' };
const mission = {
  runId: 'm',
  status: 'running',
  level: 'L4',
  offlineRecovery: true,
  startedAt: '2026',
  limits: { localWorkers: true, subscriptionOnly: true, maxTokens: 500000, ticketTokens: 500000 },
  ticketIds: ['a']
};
const unit = nextUnit(mission, project, ticket, phase, []);
const ref = {
  ticketId: ticket.id,
  phaseId: phase.id,
  revision: ticket.revision,
  projectId: project.id,
  context: { ticket, project },
  startedAt: '2026-01'
};
const sha = 'a'.repeat(40);
const build = {
  ...ref,
  id: 'b',
  type: 'execute',
  sourceCheckpoint: { changed: true, sha },
  unit,
  buildSteps: { checks: [{}] }
};
const report = (count = 11) => ({
  passed: true,
  checks: [{ kind: 'test', name: 'tests', passed: true, tests: { status: 'observed', count } }]
});
const check = {
  ...ref,
  id: 'c',
  type: 'verification',
  status: 'succeeded',
  postBuild: { buildRunId: 'b', checkpoint: { sha } },
  report: report(),
  unitProgress: measureUnit(build, report(), ['test_stock.py'])
};

test('a step advances only for a matching verified checkpoint and preserves prior test counts', () => {
  const next = nextUnit(mission, project, ticket, phase, [build, check]);
  assert.equal(next.id, 'AC2');
  assert.deepEqual(next.passed, ['AC1']);
  assert.equal(next.sha, sha);
  assert.deepEqual(next.counts, [{ name: 'tests', count: 11 }]);
  assert.match(unitPrompt({ map: [], commands: 4 }, next, ticket, project.testProfile), /2\) Find rows/);
  assert.equal(
    nextUnit(mission, project, ticket, phase, [build, { ...check, status: 'failed', report: { passed: false } }]).id,
    'AC1'
  );
  for (const bad of [
    { unitProgress: null },
    { unitProgress: { ...check.unitProgress, sha: 'b'.repeat(40) } },
    { unitProgress: { ...check.unitProgress, passed: ['AC2'] } },
    { postBuild: { ...check.postBuild, checkpoint: { sha: 'bad' } } }
  ]) {
    assert.throws(() => nextUnit(mission, project, ticket, phase, [build, { ...check, ...bad }]));
  }
  assert.throws(() => nextUnit(mission, project, { ...ticket, requirements: 'revised' }, phase, [build, check]));
  for (const patch of [{ offlineRecovery: false }, { level: 'L3' }, { status: 'stopped' }, { ticketIds: ['a', 'b'] }]) {
    assert.equal(nextUnit({ ...mission, ...patch }, project, ticket, phase, []), undefined);
  }
});

test('missing executable tests, falling counts, repeated checks and unmapped changes cannot earn a new step', () => {
  const prior = { ...build, unit: { ...unit, counts: [{ name: 'tests', count: 10 }] } };
  for (const [count, files] of [
    [9, ['test_stock.py']],
    [10, ['test_stock.py']],
    [11, ['stock.py']],
    [null, ['test_stock.py']]
  ]) {
    const proof = report(count);
    assert.equal(measureUnit(prior, proof, files), undefined);
    assert.equal(proof.passed, false);
  }
  assert.equal(measureUnit(prior, report(), ['test_stock.py']).final, false);
  const last = {
    ...build,
    unit: { ...unit, index: 5, passed: ['AC1', 'AC2', 'AC3', 'AC4', 'AC5'] },
    buildSteps: { checks: Array.from({ length: 6 }, () => ({})) }
  };
  assert.ok(measureUnit(last, report(), ['test_stock.py']).final);
});

test('progress releases the next allowance without replenishing the mission, review or failed step balances', () => {
  const spent = { ...build, usage: { inputTokens: 123000, cachedInputTokens: 112000, outputTokens: 7000 } };
  const next = nextUnit(mission, project, ticket, phase, [spent, check]);
  assert.equal(unitAllowance(mission, [], ticket.id, unit, 400000), 160000);
  assert.equal(unitAllowance(mission, [spent], ticket.id, unit, 270000), 0);
  assert.equal(unitAllowance(mission, [spent], ticket.id, next, 270000), 78000);
  assert.equal(missionTokens(mission, [spent]), 130000);
  assert.equal(unitAllowance(mission, [spent], ticket.id, next, 50000), 50000);
  assert.equal(
    discoveryLimit(
      { commands: 4, overlap: 120 },
      { reads: [{ whole: 0, excerpt: 3, overlap: 150 }], completed: 3, outputBytes: 20000 },
      true
    ),
    'Repeated source reads'
  );
});

test('cloning leaves module caches behind without affecting dependencies, source trees or other build outputs', async t => {
  const { dir } = await temporaryWorkspace(t, 'peyton-clean-');
  const folder = join(dir, 'base'),
    dataDir = join(dir, 'state');
  await mkdir(join(folder, 'build/module-cache'), { recursive: true });
  await writeFile(join(folder, 'build/module-cache/old.pcm'), 'location dependent');
  await writeFile(join(folder, 'build/build-number'), '42');
  await writeFile(join(folder, 'source.swift'), 'let x = 1');
  const copy = await createWorkspace({ folder, dataDir, projectId: 'p', ticketId: 'a' });
  assert.deepEqual(await readdir(join(copy.path, 'build')), ['build-number']);
  assert.equal(await readFile(join(folder, 'build/module-cache/old.pcm'), 'utf8'), 'location dependent');
  await mkdir(join(copy.path, 'build/module-cache'));
  await writeFile(join(copy.path, 'build/module-cache/previous.pcm'), 'older');
  const archive = join(dataDir, 'saved');
  assert.deepEqual(await isolateCompilerCaches(copy.path, archive), ['build/module-cache']);
  assert.equal(
    await readFile(join(archive, (await readdir(archive))[0], 'build-module-cache/previous.pcm'), 'utf8'),
    'older'
  );
  assert.equal(await readFile(join(copy.path, 'build/build-number'), 'utf8'), '42');
  await symlink(folder, join(copy.path, 'build/module-cache'), 'dir');
  await assert.rejects(isolateCompilerCaches(copy.path, archive), /Unsafe/);
  assert.equal(await readFile(join(folder, 'source.swift'), 'utf8'), 'let x = 1');
});

import { preflightRetry } from '../lib/mission-readiness.mjs';
test('only an unused preflight refusal can rebind an obsolete investigation to the exact newer draft', () => {
  const item = { ...ticket, projectId: project.id };
  const job = { id: 'queue', activeRunId: 'refused' };
  const previous = { ...mission, status: 'stopped', investigation: { runId: 'old', sha: 'old' } };
  const refused = {
    ...ref,
    id: job.activeRunId,
    queueId: job.id,
    missionId: mission.runId,
    type: 'execute',
    status: 'failed',
    unit: { sha, parentId: build.id },
    error: 'The working copy changed after investigation. Inspect the new checkpoint before retrying.'
  };
  const retry = (change = {}, state = previous, proof = check) =>
    preflightRetry([build, proof, { ...refused, ...change }], job, item, phase, state);
  assert.deepEqual(retry(), { runId: refused.id, sha, phaseId: phase.id, preflight: true });
  for (const change of [
    { usage: { inputTokens: 1 } },
    { sourceCheckpoint: { sha } },
    { providerSession: 'started' },
    { revision: 1 },
    { error: 'different error' },
    { unit: { sha: 'another', parentId: build.id } }
  ])
    assert.equal(retry(change), undefined);
  assert.equal(retry({}, { ...previous, investigation: { sha } }), undefined);
  assert.equal(retry({}, previous, { ...check, postBuild: null }), undefined);
  const scoped = {
    ...refused,
    id: 'diagnostic',
    efficiency: { skills: [{ id: 'peyton-diagnose' }] },
    error: 'The local step could not be scoped to this checkpoint.'
  };
  const chained = first =>
    preflightRetry([build, check, first, scoped], { ...job, activeRunId: scoped.id }, item, phase, {
      ...previous,
      investigation: retry()
    });
  assert.equal(chained(refused).sha, sha);
  assert.equal(chained({ ...refused, usage: { outputTokens: 20 } }), undefined);
  assert.equal(chained({ ...refused, unit: { ...refused.unit, sha: 'stale' } }), undefined);
});
