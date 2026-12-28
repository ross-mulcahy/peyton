import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rename, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createStore, id, now } from '../lib/store.mjs';
import { createConnections } from '../lib/connections.mjs';
import { createBackups, validateBackup } from '../lib/backups.mjs';
import { prepareRestore, commitRestore } from '../lib/restore-journal.mjs';
import { createApp } from '../server.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const rehash = backup => ({
  ...backup,
  sha256: digest(JSON.stringify({ createdAt: backup.createdAt, data: backup.data, files: backup.files }))
});
const result = {
  outcome: 'completed',
  summary: 'A real test result',
  deliverables: ['A stored output'],
  questions: []
};

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'peyton-backup-test-'));
  const store = createStore(directory);
  const project = store.put('projects', {
    id: id(),
    name: 'Work project',
    workspace: 'work',
    brief: 'A project brief',
    path: '',
    createdAt: now()
  });
  const personal = store.put('projects', {
    id: id(),
    name: 'Personal project',
    workspace: 'personal',
    brief: 'Personal context',
    path: '',
    createdAt: now()
  });
  const ticket = store.newTicket(project, {
    title: 'A task',
    requirements: 'Produce output',
    acceptance: 'Output reviewed'
  });
  store.newTicket(personal, { title: 'Personal task' });
  const run = store.put('runs', {
    id: id(),
    type: 'execute',
    projectId: project.id,
    ticketId: ticket.id,
    phaseId: ticket.phases[0].id,
    phaseName: 'Execute',
    provider: 'codex',
    model: '',
    effort: 'low',
    allowEdits: false,
    status: 'succeeded',
    startedAt: now(),
    endedAt: now(),
    revision: 1,
    brief: '',
    events: [],
    result,
    error: '',
    imported: false,
    retryOf: null,
    context: { project, ticket }
  });
  ticket.questions.push({ id: id(), question: 'For whom?', answer: 'The owner', runId: run.id, createdAt: now() });
  ticket.notes.push({ id: id(), text: 'Keep it small', createdAt: now() });
  store.put('tickets', ticket);
  await mkdir(join(directory, 'runs', run.id), { recursive: true });
  await writeFile(join(directory, 'runs', run.id, 'result.json'), JSON.stringify(result));
  const backups = createBackups(store, directory);
  t.after(async () => {
    backups.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { directory, store, project, ticket, run, backups };
}

test('DeepSeek credentials persist privately, metadata check has no model request, and the public state excludes secrets', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'peyton-key-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const requests = [];
  const connections = await createConnections(directory, {
    env: {},
    fetchImpl: async (url, options) => {
      requests.push({ url, options });
      return new Response(JSON.stringify({ is_available: true, balance_infos: [{ total_balance: '123.45' }] }), {
        status: 200
      });
    }
  });
  const saved = await connections.save({ apiKey: 'test-secret-never-returned', model: 'test-model', enabled: true });
  assert.equal(saved.available, true);
  assert.ok(!JSON.stringify(saved).includes('test-secret'));
  assert.equal((await stat(join(directory, 'connections.private.json'))).mode & 0o777, 0o600);
  const checked = await connections.check();
  assert.equal(requests[0].url, 'https://api.deepseek.com/user/balance');
  assert.equal(requests[0].options.body, undefined);
  assert.equal(requests[0].options.headers.Authorization, 'Bearer test-secret-never-returned');
  assert.equal(checked.lastCheck.ok, true);
  assert.equal(checked.lastCheck.creditAvailable, true);
  assert.ok(!JSON.stringify(checked).includes('123.45'));
  const reopened = await createConnections(directory, { env: {} });
  assert.equal(reopened.privateConfig().apiKey, 'test-secret-never-returned');
  await reopened.save({ enabled: false });
  assert.equal(reopened.publicStatus().available, false);
  await assert.rejects(reopened.check(), /Save and enable/);
});

test('key rejection is distinct from an accepted key without credit; replacement clears prior verification', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'peyton-key-errors-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let status = 401;
  const connections = await createConnections(directory, {
    env: {},
    fetchImpl: async () => new Response(JSON.stringify({ is_available: false }), { status })
  });
  await connections.save({ apiKey: 'first-key' });
  assert.equal((await connections.check()).lastCheck.ok, false);
  status = 200;
  const checked = await connections.check();
  assert.equal(checked.lastCheck.ok, true);
  assert.equal(checked.lastCheck.creditAvailable, false);
  await connections.save({ apiKey: 'replacement-key' });
  assert.equal(connections.publicStatus().lastCheck, null);
});

test('a full backup restores both boards and artifacts, preserves credentials, and creates a usable recovery backup', async t => {
  const f = await fixture(t);
  await writeFile(join(f.directory, 'connections.private.json'), 'PRIVATE CONNECTION SECRET');
  const saved = await f.backups.save();
  const raw = await f.backups.read(saved.id);
  const backup = validateBackup(JSON.parse(raw));
  assert.equal(backup.data.projects.length, 2);
  assert.equal(backup.files.length, 1);
  assert.ok(!raw.toString().includes('PRIVATE CONNECTION SECRET'));
  assert.equal((await f.backups.list()).length, 1);
  assert.equal((await stat(join(f.directory, 'backups', `${saved.id}.peyton-backup.json`))).mode & 0o777, 0o600);
  const extra = f.store.newTicket(f.project, { title: 'Created after the backup' });
  await writeFile(join(f.directory, 'runs', f.run.id, 'result.json'), 'CHANGED OUTPUT');
  const preview = f.backups.preview(backup);
  assert.equal(preview.current.tickets, 3);
  assert.equal(preview.counts.tickets, 2);
  const restored = await f.backups.restore(preview.token);
  assert.equal(f.store.all('tickets').length, 2);
  assert.throws(() => f.store.get('tickets', extra.id), /not found/);
  assert.equal(f.store.get('tickets', f.ticket.id).questions[0].answer, 'The owner');
  assert.equal(f.store.get('tickets', f.ticket.id).notes[0].text, 'Keep it small');
  assert.equal(await readFile(join(f.directory, 'runs', f.run.id, 'result.json'), 'utf8'), JSON.stringify(result));
  assert.equal(await readFile(join(f.directory, 'connections.private.json'), 'utf8'), 'PRIVATE CONNECTION SECRET');
  const recovery = validateBackup(JSON.parse(await f.backups.read(restored.recoveryBackup.id)));
  assert.equal(recovery.data.tickets.length, 3);
  assert.equal(Buffer.from(recovery.files[0].content, 'base64').toString(), 'CHANGED OUTPUT');
  await assert.rejects(f.backups.restore(preview.token), /expired/);
});

test('tampering, broken references, duplicate IDs and path traversal are rejected before restore', async t => {
  const f = await fixture(t);
  const saved = await f.backups.save();
  const backup = JSON.parse(await f.backups.read(saved.id));
  const badHash = structuredClone(backup);
  badHash.data.projects[0].name = 'Tampered';
  assert.throws(() => f.backups.preview(badHash), /checksum/);
  const badReference = structuredClone(backup);
  badReference.data.tickets[0].projectId = id();
  assert.throws(() => f.backups.preview(rehash(badReference)), /ticket record/);
  const duplicate = structuredClone(backup);
  duplicate.data.projects.push(duplicate.data.projects[0]);
  assert.throws(() => f.backups.preview(rehash(duplicate)), /Duplicate/);
  const traversal = structuredClone(backup);
  traversal.files[0].path = 'runs/../../connections.private.json';
  assert.throws(() => f.backups.preview(rehash(traversal)), /artifact path/);
  assert.equal(f.store.all('tickets').length, 2);
});

test('database restore failure rolls back records and artifact replacement', async t => {
  const f = await fixture(t);
  const saved = await f.backups.save();
  const extra = f.store.newTicket(f.project, { title: 'Must survive failed restore' });
  await writeFile(join(f.directory, 'runs', f.run.id, 'result.json'), 'CURRENT ARTIFACT');
  const faultyStore = {
    ...f.store,
    put: () => {
      throw new Error('Simulated disk failure');
    }
  };
  const backups = createBackups(faultyStore, f.directory);
  t.after(() => backups.close());
  const preview = backups.preview(JSON.parse(await f.backups.read(saved.id)));
  await assert.rejects(backups.restore(preview.token), /Simulated disk failure/);
  assert.equal(f.store.get('tickets', extra.id).title, 'Must survive failed restore');
  assert.equal(await readFile(join(f.directory, 'runs', f.run.id, 'result.json'), 'utf8'), 'CURRENT ARTIFACT');
});

test('restored unfinished runs are interrupted and never launched', async t => {
  const f = await fixture(t);
  f.store.put('runs', { ...f.run, status: 'running', result: null });
  f.store.put('tickets', { ...f.ticket, status: 'in_progress' });
  const saved = await f.backups.save();
  const preview = f.backups.preview(JSON.parse(await f.backups.read(saved.id)));
  await f.backups.restore(preview.token);
  assert.equal(f.store.get('runs', f.run.id).status, 'interrupted');
  assert.equal(f.store.get('tickets', f.ticket.id).condition, 'interrupted');
});

test('settings and backup HTTP routes protect secrets, require restore confirmation, and reject active-run backups', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'peyton-settings-api-'));
  let workerCredentials;
  let calls = 0;
  const app = createApp({
    dataDir: directory,
    checkCodex: async () => ({ available: true }),
    connectionOptions: { env: {}, fetchImpl: async () => new Response(JSON.stringify({ is_available: true })) },
    workers: {
      deepseek: async ({ credentials, signal }) => {
        workerCredentials = credentials;
        if (++calls === 1) return result;
        return new Promise((resolve, reject) =>
          signal.addEventListener('abort', () => reject(new Error('Cancelled')), { once: true })
        );
      }
    }
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${app.server.address().port}`;
  const token = (await (await fetch(url + '/api/state')).json()).csrf;
  const request = async (path, body, method = 'POST') => {
    const response = await fetch(url + path, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Peyton-Token': token },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    return { status: response.status, data: await response.json() };
  };
  const secret = 'test-key-private-from-backups';
  assert.equal((await request('/api/connections/deepseek', { apiKey: secret, model: 'test-model' })).status, 200);
  assert.equal((await request('/api/connections/deepseek/check', {})).data.lastCheck.ok, true);
  const project = (await request('/api/projects', { name: 'Project', workspace: 'work' })).data;
  const ticket = (
    await request('/api/tickets', {
      projectId: project.id,
      title: 'Text task',
      provider: 'deepseek',
      requirements: 'Draft text',
      acceptance: 'Text exists'
    })
  ).data;
  await request('/api/billing/rates', { rates: [{ model: 'test-model', inputUsd: 1, outputUsd: 1 }] });
  await request(`/api/tickets/${ticket.id}/budget`, { budgetUsd: 1 });
  const approvedRun = async () => {
    const input = { type: 'execute', ticketId: ticket.id };
    const quote = (await request('/api/runs/quote', input)).data;
    return request('/api/runs', {
      ...input,
      approvePaid: true,
      approvedMaxUsd: quote.reservationUsd,
      quoteKey: quote.quoteKey
    });
  };
  const run = (await approvedRun()).data;
  for (let i = 0; i < 100 && app.store.get('runs', run.id).status === 'running'; i++)
    await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(workerCredentials.apiKey, secret);
  const state = await request('/api/state', undefined, 'GET');
  assert.ok(!JSON.stringify(state.data).includes(secret));
  const backup = await request('/api/backups', {});
  assert.equal(backup.status, 200);
  const download = await request(`/api/backups/${backup.data.id}/download`, undefined, 'GET');
  assert.equal(download.data.format, 'peyton-backup');
  assert.ok(!JSON.stringify(download.data).includes(secret));
  const preview = await request('/api/backups/preview', { backup: download.data });
  assert.equal((await request('/api/backups/restore', { token: preview.data.token })).status, 400);
  const activeRun = (await approvedRun()).data;
  assert.equal((await request('/api/backups', {})).status, 409);
  assert.equal((await request('/api/backups/restore', { token: preview.data.token, confirm: true })).status, 409);
  await request(`/api/runs/${activeRun.id}/cancel`, {});
  for (let i = 0; i < 100 && app.store.get('runs', activeRun.id).status === 'running'; i++)
    await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal((await request('/api/backups/restore', { token: preview.data.token, confirm: true })).status, 200);
});

test('v2 preserves project chat, compact evidence and full event history, deduplicating only artifact content', async t => {
  const { store, backups, directory, run, project } = await fixture(t);
  const events = Array.from({ length: 220 }, (_, i) => ({ type: 'agent_message', text: 'chat ' + i }));
  events.push({ type: 'file_change', changes: [{ path: 'example.txt' }] });
  const chat = store.put('runs', { ...run, id: id(), type: 'chat', ticketId: null, phaseId: null, events });
  await mkdir(join(directory, 'runs', chat.id));
  const output = join(directory, 'runs', chat.id, 'result.json');
  await writeFile(output, JSON.stringify(result));
  store.put('runs', {
    id: id(),
    projectId: project.id,
    ticketId: run.ticketId,
    type: 'verification',
    provider: 'local',
    status: 'succeeded',
    evidenceReconciliation: {},
    report: { passed: true, checks: [] }
  });
  const meta = await backups.save();
  assert.equal((await backups.inspect()).bytes, meta.bytes);
  const backup = JSON.parse(await backups.read(meta.id));
  assert.equal(backup.version, 2);
  assert.equal(backup.files.length, 2);
  assert.equal(backup.files[1].content, undefined);
  assert.equal(backup.files[0].sha256, backup.files[1].sha256);
  const invalid = structuredClone(backup);
  invalid.files[1].sha256 = digest('absent');
  assert.throws(() => validateBackup(rehash(invalid)), /missing/);
  const crossed = structuredClone(backup);
  crossed.data.runs.find(r => r.id === chat.id).ticketId = backup.data.tickets.find(t => t.projectId !== project.id).id;
  assert.throws(() => validateBackup(rehash(crossed)), /invalid project or ticket/);
  const old = structuredClone(backup);
  old.version = 1;
  assert.throws(() => validateBackup(old), /missing/);
  old.files[1].content = old.files[0].content;
  validateBackup(rehash(old));
  await writeFile(output, 'replaced');
  await backups.restore(backups.preview(backup).token);
  assert.deepEqual(store.runEvents(chat.id, { limit: -1 }), events);
  assert.equal(await readFile(output, 'utf8'), JSON.stringify(result));
  assert.equal(store.get('runs', chat.id).ticketId, null);
});

test('restore disarms pending guidance, missions, active working copies and decision reviews', async t => {
  const { store, backups, ticket, project, run } = await fixture(t);
  const key = 'autopilot:' + project.id;
  const funding = 'execution-allowance:' + project.id;
  const objective = 'project-objective:' + id();
  const site = 'project-site:' + project.id;
  store.put('local_settings', { id: site, projectId: project.id, stopped: false });
  store.put('local_settings', { id: objective, status: 'queued', projectId: project.id });
  store.put('local_settings', { id: funding, active: true, projectId: project.id, grantId: id() });
  store.put('local_settings', { id: key, status: 'running' });
  store.put('runs', { ...run, goal: { maxMinutes: 10 } });
  store.put('tickets', {
    ...ticket,
    goalRunId: run.id,
    status: 'review',
    workCopy: { status: 'active', path: '/untrusted' },
    phases: ticket.phases.map(p => ({ ...p, status: 'completed' })),
    guidance: { status: 'requested' },
    decisionReviews: [{ id: id(), status: 'pending', version: 1 }]
  });
  const saved = await backups.save();
  const { recoveryBackup } = await backups.restore(backups.preview(JSON.parse(await backups.read(saved.id))).token);
  const current = store.get('tickets', ticket.id);
  assert.equal(current.status, 'ready');
  assert.equal(current.phases[0].status, 'pending');
  assert.equal(current.guidance.status, 'interrupted');
  assert.equal(current.decisionReviews[0].status, 'interrupted');
  assert.equal(current.workCopy, undefined);
  assert.equal(current.goalRunId, undefined);
  assert.equal(store.get('runs', run.id).goal, undefined);
  assert.throws(() => store.get('local_settings', key), /not found/);
  assert.throws(() => store.get('local_settings', funding), /not found/);
  assert.throws(() => store.get('local_settings', objective), /not found/);
  assert.throws(() => store.get('local_settings', site), /not found/);
  assert.equal(
    store.get('local_settings', 'archived-restore:' + recoveryBackup.id + ':' + key).original.status,
    'running'
  );
});

test('startup recovers the same generation of records and artifacts after interruption at each restore boundary', async t => {
  for (const phase of ['prepared', 'moved', 'installed', 'committed'])
    await t.test(phase, async t => {
      const dir = await mkdtemp(join(tmpdir(), 'peyton-recovery-'));
      const key = id();
      const current = join(dir, 'runs');
      const previous = join(dir, 'backups', key + '-previous-artifacts');
      const next = join(dir, '.restore-' + key, 'runs');
      let store = createStore(dir);
      t.after(async () => {
        store.close();
        await rm(dir, { recursive: true, force: true });
      });
      await mkdir(join(dir, 'backups'), { recursive: true });
      await mkdir(current, { recursive: true });
      await mkdir(next, { recursive: true });
      await writeFile(join(current, 'marker'), 'old');
      await writeFile(join(next, 'marker'), 'new');
      const set = value => store.put('projects', { id: 'example', value });
      set('old');
      assert.equal(prepareRestore(store.db, dir, key), true);
      if (phase !== 'prepared') await rename(current, previous);
      if (['installed', 'committed'].includes(phase)) await rename(next, current);
      if (phase === 'committed')
        store.atomic(() => {
          set('new');
          commitRestore(store.db);
        });
      const expected = phase === 'committed' ? 'new' : 'old';
      for (let n = 0; n < 2; n++) {
        store.close();
        store = createStore(dir);
        assert.equal(store.get('projects', 'example').value, expected);
        assert.equal(await readFile(join(current, 'marker'), 'utf8'), expected);
      }
    });
});
