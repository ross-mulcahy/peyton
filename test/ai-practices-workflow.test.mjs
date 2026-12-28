import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createApp } from '../server.mjs';

const complete = {
  outcome: 'completed',
  summary: 'Synthetic change implemented.',
  deliverables: [],
  questions: [],
  permissionRequest: null,
  blocker: null,
  evidence: { criteria: [], commandsRun: [], filesChanged: ['app.js'] }
};
async function fixture(t, worker, { isolation = 'shared', autonomy = 'L1' } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'peyton-practices-api-'))),
    projectRoot = join(root, 'project');
  await mkdir(join(projectRoot, 'test'), { recursive: true });
  await writeFile(join(projectRoot, 'app.js'), 'export const value = 1;');
  await writeFile(join(projectRoot, 'test', 'app.test.js'), "test('value',()=>assert.equal(value,1));");
  const app = createApp({
    dataDir: join(root, 'data'),
    connectionOptions: { env: {} },
    checkCodex: async () => ({ available: true }),
    getModels: async () => [],
    verificationOptions: {
      commandImpl: async () => ({ passed: true, exitCode: 0, log: '# tests 1\n# pass 1', error: '' })
    },
    workers: {
      codex: async args =>
        args.run.type === 'review'
          ? {
              verdict: 'approve',
              summary: 'Matches the fixture criteria.',
              criteria: [{ id: 'AC1', status: 'met', evidence: 'app.js:1' }],
              findings: []
            }
          : worker(args)
    }
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${app.server.address().port}`,
    csrf = (await (await fetch(url + '/api/state')).json()).csrf;
  async function post(path, body, status = 200) {
    const response = await fetch(url + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Peyton-Token': csrf },
      body: JSON.stringify(body)
    });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  }
  const project = await post('/api/projects', {
    name: 'Synthetic practice workflow',
    workspace: 'personal',
    path: projectRoot,
    folderAccess: 'read-write',
    isolation,
    autonomy,
    testProfile: {
      version: 1,
      commands: [{ name: 'unit', kind: 'test', argv: ['node', '--test'] }],
      sources: ['app.js', 'test/app.test.js']
    }
  });
  const ticket = body =>
    post('/api/tickets', {
      projectId: project.id,
      title: 'Build',
      requirements: 'Set value to two.',
      acceptance: 'AC1: Value is two.',
      provider: 'codex',
      phases: ['Build'],
      ...body
    });
  async function until(predicate) {
    for (let i = 0; i < 500; i++) {
      if (predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw Error('Synthetic workflow did not settle.');
  }
  return { app, project, post, ticket, until };
}

test('risk assumptions lock with scope and revision history; early command evidence is saved on the run', async t => {
  const f = await fixture(t, async ({ directory, onEvent }) => {
    onEvent({
      type: 'command_execution',
      itemId: 'probe',
      text: 'node probe.js',
      exitCode: 0,
      status: 'completed',
      outputBytes: 20
    });
    await writeFile(join(directory, 'app.js'), 'export const value = 2;');
    onEvent({ type: 'file_change', changes: [{ path: 'app.js' }], status: 'completed' });
    return {
      ...complete,
      riskProbe: {
        status: 'passed',
        evidence: 'The local adapter reports support.',
        command: 'node probe.js',
        exitCode: 0
      }
    };
  });
  const ticket = await f.ticket({ riskFirst: 'Check the local adapter supports export with node probe.js.' });
  const run = await f.post('/api/runs', { ticketId: ticket.id, type: 'execute' });
  await f.until(() => f.app.store.get('runs', run.id).status !== 'running');
  const finished = f.app.store.get('runs', run.id);
  assert.equal(finished.status, 'succeeded', finished.error);
  assert.equal(finished.riskProbe.observed, true);
  assert.equal(finished.toolEfficiency.completed, 1);
  const current = f.app.store.get('tickets', ticket.id);
  assert.equal(current.baseline.riskFirst, ticket.riskFirst);
  const revised = await f.post(`/api/tickets/${ticket.id}/revise`, {
    title: ticket.title,
    requirements: ticket.requirements,
    acceptance: ticket.acceptance,
    riskFirst: 'Probe the corrected adapter first.',
    expectedUpdatedAt: current.updatedAt
  });
  assert.equal(revised.revision, 2);
  assert.equal(revised.revisionHistory[0].riskFirst, ticket.riskFirst);
  assert.equal(revised.riskFirst, 'Probe the corrected adapter first.');
});

test('a late probe cannot complete the editing phase or enter automated verification', async t => {
  const f = await fixture(t, async ({ directory, onEvent }) => {
    await writeFile(join(directory, 'app.js'), 'export const value = 2;');
    onEvent({ type: 'file_change', changes: [{ path: 'app.js' }] });
    onEvent({ type: 'command_execution', text: 'node probe.js', exitCode: 0 });
    return {
      ...complete,
      riskProbe: { status: 'passed', evidence: 'A late check.', command: 'node probe.js', exitCode: 0 }
    };
  });
  const ticket = await f.ticket({ riskFirst: 'Probe first.' });
  const run = await f.post('/api/runs', { ticketId: ticket.id, type: 'execute' });
  await f.until(() => f.app.store.get('runs', run.id).status !== 'running');
  assert.equal(f.app.store.get('runs', run.id).failureKind, 'risk_probe');
  assert.equal(f.app.store.get('tickets', ticket.id).phases[0].status, 'pending');
  assert.equal(f.app.store.all('runs').filter(r => r.type === 'verification').length, 0);
});

test('reviewed scoping drafts retain their risk assumption on import', async t => {
  const draft = {
    title: 'Probe adapter',
    requirements: 'Add a bounded export.',
    acceptance: 'AC1: Export is evidenced.',
    riskFirst: 'Probe adapter export support first.',
    phases: ['Build']
  };
  const f = await fixture(t, async () => ({ summary: 'Synthetic scoped plan.', tickets: [draft] }));
  const run = await f.post('/api/runs', { type: 'scope', projectId: f.project.id, brief: 'Plan an export.' });
  await f.until(() => f.app.store.get('runs', run.id).status !== 'running');
  const preview = await f.post(`/api/runs/${run.id}/draft-recommendations`, { tickets: [draft] });
  const reviewed = { ...draft, assignments: [{ provider: 'manual', model: '', effort: 'medium' }] };
  const result = await f.post(`/api/runs/${run.id}/import`, {
    tickets: [reviewed],
    recommendationsFingerprint: preview.fingerprint
  });
  assert.equal(result.tickets[0].riskFirst, draft.riskFirst);
  assert.equal(result.tickets[0].status, 'inbox');
  assert.equal(f.app.store.all('queue').length, 0);
});

test('a focused test failure in its own copy parks that ticket while independent L3 work completes', async t => {
  const f = await fixture(
    t,
    async ({ run, directory, onEvent }) => {
      const path = run.context.ticket.title === 'Focused' ? 'test/app.test.js' : 'app.js';
      await writeFile(
        join(directory, path),
        path.startsWith('test/') ? "test.only('value',()=>assert.equal(value,1));" : 'export const value = 2;'
      );
      onEvent({ type: 'file_change', changes: [{ path }], status: 'completed' });
      return { ...complete, evidence: { ...complete.evidence, filesChanged: [path] } };
    },
    { isolation: 'ticket', autonomy: 'L3' }
  );
  const first = await f.ticket({ title: 'Focused' }),
    second = await f.ticket({ title: 'Independent' });
  const dependant = await f.ticket({ title: 'Dependant', dependencies: [first.id] });
  await f.post(`/api/projects/${f.project.id}/autopilot`, { action: 'start' });
  await f.until(() => f.app.store.get('local_settings', `autopilot:${f.project.id}`).status !== 'running');
  const jobs = f.app.store.all('queue');
  assert.equal(jobs.find(j => j.ticketId === first.id).status, 'paused');
  assert.equal(jobs.find(j => j.ticketId === second.id).status, 'completed');
  assert.notEqual(jobs.find(j => j.ticketId === dependant.id).status, 'completed');
  const failed = f.app.store.where('runs', 'ticketId', first.id).find(r => r.status === 'failed');
  assert.equal(failed.failureKind, 'test_integrity');
  assert.equal(failed.testIntegrity.passed, false);
  assert.equal(f.app.store.get('tickets', first.id).phases[0].status, 'pending');
  assert.equal(f.app.store.get('tickets', second.id).status, 'review');
  await f.post(`/api/queue/${jobs.find(j => j.ticketId === first.id).id}/resume`, {});
  await f.until(() => {
    const attempts = f.app.store.where('runs', 'ticketId', first.id);
    return attempts.length > 1 && attempts.at(-1).status !== 'running';
  });
  const retried = f.app.store.where('runs', 'ticketId', first.id).at(-1);
  assert.equal(retried.status, 'failed', retried.error);
  assert.equal(retried.testIntegrity.passed, false, 'An unchanged focused test is still blocked on retry.');
});
