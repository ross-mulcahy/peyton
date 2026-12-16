import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server.mjs';
import { planSignature } from '../lib/queue.mjs';
import { decisionGroups } from '../lib/decision-groups.mjs';
import { resolutionSummary, recordingsReady } from '../public/mission-insights.js';

async function fixture(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'peyton-decisions-'))),
    path = join(dir, 'project');
  await mkdir(path);
  const calls = [];
  const app = createApp({
    dataDir: join(dir, 'data'),
    checkCodex: async () => ({ available: true }),
    connectionOptions: { env: {} },
    getModels: async () => [],
    workers: {
      codex: async () => {
        calls.push(true);
        throw Error('Unexpected provider');
      }
    }
  });
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
    assert.deepEqual(calls, []);
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const api = 'http://127.0.0.1:' + app.server.address().port + '/api/';
  const get = async path => (await fetch(api + path)).json();
  const { csrf } = await get('state');
  const post = async (path, body, status = 200) => {
    const res = await fetch(api + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Peyton-Token': csrf },
      body: JSON.stringify(body)
    });
    const data = await res.json();
    assert.equal(res.status, status, JSON.stringify(data).slice(0, 250));
    return data;
  };
  const project = await post('projects', {
    name: 'Calendar',
    workspace: 'personal',
    path,
    isolation: 'ticket',
    autonomy: 'L4',
    folderAccess: 'read-write'
  });
  const { store } = app,
    route = 'projects/' + project.id + '/autopilot';
  function add(title, extra = []) {
    const ticket = {
      ...store.newTicket(project, { title }),
      status: 'ready',
      condition: 'needs_input',
      questions: ['Which date format should we use?', ...extra].map(question => ({
        id: randomUUID(),
        question,
        answer: ''
      }))
    };
    store.put('tickets', ticket);
    return ticket;
  }
  const source = add('Source'),
    [group] = decisionGroups(project, [source]);
  await post('projects/' + project.id + '/decision-groups', {
    version: group.version,
    answer: 'YYYY-MM-DD',
    remember: true
  });
  const read = t => store.get('tickets', t.id);
  const saved = read(source);
  saved.decisionReviews.at(-1).status = 'applied';
  store.put('tickets', saved);
  const mixed = add('Inbox <example>', ['Approve this screenshot?']),
    simple = add('Events'),
    excluded = add('Other');
  for (const ticket of [mixed, simple, excluded]) {
    const stamp = new Date().toISOString();
    store.put('queue', {
      id: randomUUID(),
      projectId: project.id,
      ticketId: ticket.id,
      mode: 'continue',
      status: 'paused',
      manualPause: false,
      waitingOn: 'owner',
      accessMode: 'inherit',
      updatedAt: stamp,
      signature: planSignature(ticket, project),
      runIds: [],
      createdAt: stamp
    });
  }
  const request = async (...tickets) => {
    const { rows, plan } = await get(route);
    return {
      action: 'resolve',
      plan,
      selection: tickets.map(t => {
        const r = rows.find(r => r.ticketId === t.id);
        return { ticketId: t.id, ownerOnly: true, queueVersion: r.queueVersion };
      })
    };
  };
  return {
    app,
    project,
    store,
    source,
    mixed,
    simple,
    excluded,
    read,
    request,
    submit: (body, status) => post(route, body, status),
    state: () => get('state')
  };
}
test('AU-39 local decision check reuses one explicit answer, defers owner sign-off and stops on unchanged input', async t => {
  const { project, source, mixed, simple, excluded, read, request, submit, state, store } = await fixture(t);
  const before = store.all('queue');
  const body = await request(mixed);
  await submit({ ...body, modelRepair: true }, 400);
  await submit({ ...body, plan: [] }, 409);
  const first = await submit(body);
  assert.deepEqual([first.before, first.resolved, first.open], [2, 1, 1]);
  assert.equal(first.outcomes[0].remaining[0].reason, 'owner');
  const ticket = read(mixed);
  assert.equal(ticket.questions[0].answer, 'YYYY-MM-DD');
  assert.equal(ticket.questions[0].answerSources[0].ticketId, source.id);
  assert.equal(ticket.questions[1].answer, '');
  assert.equal(ticket.decisionReviews.at(-1).waitForAnswers, true);
  const replay = await submit(await request(mixed));
  assert.equal(replay.runId, first.runId);
  assert.equal(replay.unchanged, true);
  assert.deepEqual(read(mixed), ticket);
  const markup = String(resolutionSummary(await state(), project));
  assert.match(markup, /Inbox &lt;example&gt;/);
  assert.match(markup, /Owner approval required/);
  const second = await submit(await request(simple));
  assert.equal(second.assessments, 1);
  assert.equal(read(simple).decisionReviews.at(-1).status, 'awaiting_provider');
  assert.deepEqual(read(excluded), excluded);
  assert.deepEqual(store.all('queue'), before);
  assert.deepEqual(store.all('runs'), []);
});
test('AU-39 current competing or revoked defaults never authorize reuse, manual holds reject the whole selection', async t => {
  const { store, excluded, mixed, simple, request, submit, read } = await fixture(t);
  const job = store.all('queue').find(j => j.ticketId === simple.id);
  const body = await request(simple, mixed);
  store.put('queue', { ...job, manualPause: true });
  await submit(body, 409);
  assert.deepEqual(read(mixed), mixed);
  const other = read(excluded);
  other.questions[0].answer = 'DD/MM/YYYY';
  store.put('tickets', other);
  const blocked = await submit(await request(mixed));
  assert.equal(blocked.resolved, 0);
  assert.equal(blocked.outcomes[0].remaining[0].reason, 'conflict');
  store.put('tickets', excluded);
  const setting = store.all('local_settings').find(s => s.id.startsWith('question-default:'));
  store.put('local_settings', { ...setting, disabled: true });
  const revoked = await submit(await request(mixed));
  assert.notEqual(revoked.runId, blocked.runId);
  assert.equal(revoked.resolved, 0);
  assert.deepEqual(read(mixed), mixed);
});
test('AU-39 ordinary scoped mission also resolves existing holds without answering approval questions', async t => {
  const { mixed, excluded, request, submit, read } = await fixture(t);
  const mission = await submit({ ...(await request(mixed)), action: 'start', maxMinutes: 2, maxTokens: 100000 });
  assert.equal(mission.resolvedDecisions.length, 1);
  assert.deepEqual(
    read(mixed).questions.map(q => q.answer),
    ['YYYY-MM-DD', '']
  );
  assert.deepEqual(read(excluded), excluded);
});
test('AU-39 recordings replace capture instructions only while both checked files and ticket match', () => {
  const ticket = { id: 'a', projectId: 'p', revision: 2, updatedAt: 'now' };
  const recordings = ['b', 'c'].map(id => ({ id, sha256: id, ticketId: 'a' }));
  const data = {
    recordings,
    decisionPasses: [{ projectId: 'p', outcomes: [{ ...ticket, ticketId: 'a', next: 'recordings', recordings }] }]
  };
  assert.ok(recordingsReady(data, ticket));
  assert.ok(!recordingsReady(data, { ...ticket, revision: 3 }));
  assert.ok(!recordingsReady({ ...data, recordings: recordings.slice(1) }, ticket));
});
