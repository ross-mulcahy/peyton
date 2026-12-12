import { assessment } from './decision-helpers.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { createApp } from '../server.mjs';
import { createStore } from '../lib/store.mjs';

const exec = promisify(execFile);
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44]);
const completed = {
  outcome: 'completed',
  summary: 'Completed with evidence',
  deliverables: ['A reviewable text output'],
  questions: []
};
async function fixture(t, worker = async () => completed) {
  const directory = await mkdtemp(join(tmpdir(), 'peyton-review-test-'));
  const app = createApp({
    dataDir: join(directory, 'data'),
    checkCodex: async () => ({ available: true }),
    connectionOptions: { env: {} },
    workers: {
      codex: args => (args.run.type === 'decision' ? assessment() : worker(args)),
      deepseek: args => (args.run.type === 'decision' ? assessment() : worker(args))
    }
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${app.server.address().port}`;
  const csrf = (await (await fetch(url + '/api/state')).json()).csrf;
  async function request(path, body, method = 'POST') {
    const response = await fetch(url + path, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json', 'X-Peyton-Token': csrf },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    return { status: response.status, data: await response.json() };
  }
  const project = async (workspace = 'work', path = '') =>
    (await request('/api/projects', { name: `${workspace} project`, workspace, path, brief: 'A project brief' })).data;
  const ticket = async (projectId, phases = ['Execute', 'Verify']) =>
    (
      await request('/api/tickets', {
        projectId,
        title: 'Review work',
        requirements: 'Produce the deliverable',
        acceptance: 'A correct and inspected result',
        phases
      })
    ).data;
  const wait = async runId => {
    for (let i = 0; i < 300; i++) {
      const run = app.store.get('runs', runId);
      if (run.status !== 'running') return run;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('Test worker did not finish.');
  };
  const finishManually = async ticketId => {
    for (const phase of app.store.get('tickets', ticketId).phases)
      if (phase.status !== 'completed')
        assert.equal(
          (await request(`/api/tickets/${ticketId}/phases/${phase.id}/complete`, { evidence: 'Inspected manually' }))
            .status,
          200
        );
  };
  const review = (ticketId, input) => {
    const ticket = app.store.get('tickets', ticketId);
    return request(`/api/tickets/${ticketId}/review`, {
      revision: ticket.revision,
      expectedUpdatedAt: ticket.updatedAt,
      ...input
    });
  };
  t.after(async () => {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { directory, app, request, project, ticket, wait, review, finishManually, url };
}

test('capture needs no project or provider, survives reopening, and converts atomically within its workspace', async t => {
  let calls = 0;
  const f = await fixture(t, async () => {
    calls++;
    return completed;
  });
  await f.request('/api/provider-policies', { work: [], personal: [] });
  const saved = await f.request('/api/captures', {
    workspace: 'personal',
    text: 'Plan a weekend away\nDecide the details later.'
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.projectId, null);
  assert.equal(saved.data.ticketId, null);
  assert.equal(f.app.store.all('projects').length, 0);
  const reopened = createStore(join(f.directory, 'data'));
  assert.equal(reopened.get('captures', saved.data.id).text, saved.data.text);
  reopened.close();
  assert.equal((await f.request(`/api/captures/${saved.data.id}/convert`, {})).status, 400);
  const work = await f.project('work'),
    personal = await f.project('personal');
  assert.equal((await f.request(`/api/captures/${saved.data.id}/convert`, { projectId: work.id })).status, 403);
  const converted = await f.request(`/api/captures/${saved.data.id}/convert`, {
    projectId: personal.id,
    title: 'A weekend away'
  });
  assert.equal(converted.status, 200);
  assert.equal(converted.data.requirements, saved.data.text);
  assert.equal(converted.data.provider, null);
  assert.equal(converted.data.status, 'inbox');
  assert.equal(converted.data.captureId, saved.data.id);
  assert.equal((await f.request(`/api/captures/${saved.data.id}/convert`, { projectId: personal.id })).status, 409);
  assert.equal(f.app.store.all('tickets').length, 1);
  assert.equal(calls, 0);
  assert.equal(
    (await f.request('/api/captures', { workspace: 'work', projectId: personal.id, text: 'Wrong workspace' })).status,
    400
  );
  assert.equal((await f.request('/api/captures', { workspace: 'work', text: ' ' })).status, 400);
});

test('acceptance requires complete phases and a current review; accepted decisions persist', async t => {
  const f = await fixture(t);
  const project = await f.project(),
    ticket = await f.ticket(project.id);
  assert.equal((await f.review(ticket.id, { decision: 'accept' })).status, 409);
  await f.finishManually(ticket.id);
  const ready = f.app.store.get('tickets', ticket.id);
  assert.equal((await f.review(ticket.id, { decision: 'accept', revision: ready.revision + 1 })).status, 409);
  assert.equal((await f.review(ticket.id, { decision: 'accept', expectedUpdatedAt: 'stale' })).status, 409);
  const accepted = await f.review(ticket.id, { decision: 'accept', feedback: 'Meets the acceptance criteria.' });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.data.status, 'done');
  assert.equal(accepted.data.reviews[0].decision, 'accept');
  assert.equal((await f.review(ticket.id, { decision: 'accept' })).status, 409);
  const reopened = createStore(join(f.directory, 'data'));
  assert.equal(reopened.get('tickets', ticket.id).reviews[0].feedback, 'Meets the acceptance criteria.');
  reopened.close();
});

test('requesting changes reopens the selected and later phases, retains outputs, and hands feedback to the next run', async t => {
  let receivedPrompt;
  const f = await fixture(t, async ({ prompt }) => {
    receivedPrompt = prompt;
    return completed;
  });
  const project = await f.project(),
    ticket = await f.ticket(project.id);
  await f.request(`/api/tickets/${ticket.id}`, { provider: 'codex' }, 'PATCH');
  await f.request('/api/queue/settings', { paused: true });
  await f.finishManually(ticket.id);
  assert.equal(
    (await f.review(ticket.id, { decision: 'request_changes', phaseId: ticket.phases[0].id, feedback: ' ' })).status,
    400
  );
  const changes = await f.review(ticket.id, {
    decision: 'request_changes',
    phaseId: ticket.phases[1].id,
    feedback: 'Check the mobile layout and record the result.'
  });
  assert.equal(changes.status, 200);
  assert.equal(changes.data.phases[0].status, 'completed');
  assert.equal(changes.data.phases[1].status, 'pending');
  assert.equal(changes.data.condition, 'changes_requested');
  assert.match(changes.data.notes[0].text, /Check the mobile layout/);
  assert.equal(f.app.store.all('runs').length, 0, 'Global pause still blocks automatic execution');
  assert.ok(changes.data.reviews.at(-1).restartQueueId);
  await f.request('/api/queue/settings', { paused: false });
  for (let i = 0; i < 300 && !f.app.store.all('runs').length; i++) await new Promise(r => setTimeout(r, 5));
  const started = f.app.store.all('runs')[0];
  assert.equal((await f.wait(started.id)).status, 'succeeded');
  assert.match(receivedPrompt, /Check the mobile layout and record the result/);
  assert.equal((await f.review(ticket.id, { decision: 'accept' })).status, 200);
  assert.equal(f.app.store.get('tickets', ticket.id).reviews.length, 2);
  await f.request('/api/queue/settings', { paused: true });
  const reopened = await f.review(ticket.id, {
    decision: 'request_changes',
    phaseId: ticket.phases[0].id,
    feedback: 'Rework the implementation.'
  });
  assert.ok(reopened.data.phases.every(phase => phase.status === 'pending'));
  assert.equal(f.app.store.get('runs', started.id).result.summary, completed.summary);
  await f.finishManually(ticket.id);
  assert.equal(
    (
      await f.review(ticket.id, {
        decision: 'request_changes',
        phaseId: ticket.phases[0].id,
        feedback: 'x'.repeat(10000)
      })
    ).status,
    200
  );
  // The second change request asks for ticket guidance; let that call finish before backing up.
  for (
    let i = 0;
    i < 300 && ['requested', 'running'].includes(f.app.store.get('tickets', ticket.id).guidance?.status);
    i++
  )
    await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(
    (await f.request('/api/backups', {})).status,
    200,
    'Maximum-length review feedback must remain valid in backups'
  );
});

test('a review cannot accept or reopen work while an agent is still running', async t => {
  const f = await fixture(
    t,
    ({ signal }) =>
      new Promise((resolve, reject) =>
        signal.addEventListener('abort', () => reject(new Error('Cancelled')), { once: true })
      )
  );
  const project = await f.project(),
    ticket = await f.ticket(project.id);
  await f.request(`/api/tickets/${ticket.id}/phases/${ticket.phases[0].id}/complete`, {
    evidence: 'Executed manually'
  });
  const run = (await f.request('/api/runs', { type: 'execute', ticketId: ticket.id })).data;
  assert.equal(
    (await f.review(ticket.id, { decision: 'request_changes', phaseId: ticket.phases[0].id, feedback: 'Change it' }))
      .status,
    409
  );
  await f.request(`/api/runs/${run.id}/cancel`, {});
  await f.wait(run.id);
});

test('file snapshots and diffs belong to the run, exclude existing dirty changes and unsafe paths, and survive backups', async t => {
  let repo;
  const f = await fixture(t, async ({ onEvent }) => {
    await writeFile(join(repo, 'message.txt'), 'after the worker\n');
    await writeFile(join(repo, 'new.md'), '# A saved deliverable\n');
    await writeFile(join(repo, 'shot.png'), png);
    await rm(join(repo, 'deleted.txt'));
    await writeFile(join(repo, '.env'), 'SECRET_CHANGED');
    await symlink(join(f.directory, 'outside.txt'), join(repo, 'linked.txt'));
    onEvent({
      type: 'file_change',
      text: 'changed files',
      changes: [
        { path: 'message.txt' },
        { path: './message.txt' },
        { path: join(await realpath(repo), 'message.txt') },
        { path: 'new.md' },
        { path: 'shot.png' },
        { path: '.env' },
        { path: '../outside.txt' },
        { path: 'linked.txt' }
      ]
    });
    return { ...completed, deliverables: ['message.txt updated; new.md created.'] };
  });
  repo = join(f.directory, 'repo');
  await mkdir(repo);
  await writeFile(join(f.directory, 'outside.txt'), 'SECRET_OUTSIDE');
  await writeFile(join(repo, 'message.txt'), 'committed text\n');
  await writeFile(join(repo, 'deleted.txt'), 'remove this\n');
  await writeFile(join(repo, '.env'), 'SECRET_BEFORE');
  const git = args =>
    exec('git', args, { cwd: repo, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  await git(['init']);
  await git(['add', '.']);
  await git([
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'commit.gpgsign=false',
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '-m',
    'Initial'
  ]);
  await writeFile(join(repo, 'message.txt'), 'already dirty before the run\n');
  const project = await f.project('work', repo),
    ticket = await f.ticket(project.id, ['Produce']);
  const started = (await f.request('/api/runs', { type: 'execute', ticketId: ticket.id, allowEdits: true })).data;
  const run = await f.wait(started.id);
  assert.equal(run.status, 'succeeded');
  assert.ok(run.artifacts.some(a => a.path === 'new.md' && a.kind === 'file'));
  assert.ok(run.artifacts.some(a => a.path === 'deleted.txt' && a.kind === 'diff'));
  assert.ok(!run.artifacts.some(a => ['.env', '../outside.txt', 'linked.txt'].includes(a.path)));
  assert.equal(
    run.artifacts.filter(a => a.path === 'message.txt').length,
    2,
    'Relative, dot-relative, and absolute references must produce one file and one diff'
  );
  const file = run.artifacts.find(a => a.path === 'message.txt' && a.kind === 'file');
  const diff = run.artifacts.find(a => a.path === 'message.txt' && a.kind === 'diff');
  const preview = (await f.request(`/api/runs/${run.id}/artifacts/${diff.id}`, undefined, 'GET')).data;
  assert.match(preview.text, /-already dirty before the run/);
  assert.match(preview.text, /\+after the worker/);
  assert.ok(!preview.text.includes('committed text'));
  await writeFile(join(repo, 'message.txt'), 'changed again after run\n');
  assert.equal(
    (await f.request(`/api/runs/${run.id}/artifacts/${file.id}`, undefined, 'GET')).data.text,
    'after the worker\n'
  );
  assert.equal(
    (await f.request(`/api/runs/${run.id}/artifacts/00000000-0000-0000-0000-000000000000`, undefined, 'GET')).status,
    404
  );
  const download = await fetch(`${f.url}/api/runs/${run.id}/artifacts/${file.id}/download`);
  assert.match(download.headers.get('content-disposition'), /attachment/);
  assert.equal(await download.text(), 'after the worker\n');
  const shot = run.artifacts.find(a => a.path === 'shot.png');
  assert.equal(shot.media, 'image');
  const inline = await fetch(`${f.url}/api/runs/${run.id}/artifacts/${shot.id}/image`);
  assert.equal(inline.headers.get('content-type'), 'image/png');
  assert.equal(inline.headers.get('content-disposition'), null);
  assert.deepEqual(Buffer.from(await inline.arrayBuffer()), png);
  const notImage = await fetch(`${f.url}/api/runs/${run.id}/artifacts/${file.id}/image`);
  assert.equal(notImage.status, 404);
  assert.match(notImage.headers.get('content-type'), /application\/json/);
  const output = await fetch(`${f.url}/api/runs/${run.id}/output`);
  assert.match(await output.text(), /message.txt updated/);
  const saved = (await f.request('/api/backups', {})).data;
  const backup = (await f.request(`/api/backups/${saved.id}/download`, undefined, 'GET')).data;
  assert.ok(!JSON.stringify(backup).includes('SECRET_'));
  const staged = (await f.request('/api/backups/preview', { backup })).data;
  assert.equal((await f.request('/api/backups/restore', { token: staged.token, confirm: true })).status, 200);
  assert.equal(
    (await f.request(`/api/runs/${run.id}/artifacts/${file.id}`, undefined, 'GET')).data.text,
    'after the worker\n'
  );
  await writeFile(join(f.directory, 'data', 'runs', run.id, 'artifacts', `${file.id}.bin`), 'tampered');
  assert.equal((await f.request(`/api/runs/${run.id}/artifacts/${file.id}`, undefined, 'GET')).status, 409);
});

test('Inbox captures and review decisions round-trip, while older backups remain restorable', async t => {
  const f = await fixture(t);
  const project = await f.project();
  const capture = (
    await f.request('/api/captures', { workspace: 'work', text: 'Review this idea', projectId: project.id })
  ).data;
  const ticket = (await f.request(`/api/captures/${capture.id}/convert`, { projectId: project.id })).data;
  await f.finishManually(ticket.id);
  await f.review(ticket.id, { decision: 'accept', feedback: 'Looks correct' });
  const pending = (await f.request('/api/captures', { workspace: 'personal', text: 'Unassigned personal idea' })).data;
  const saved = (await f.request('/api/backups', {})).data;
  const backup = (await f.request(`/api/backups/${saved.id}/download`, undefined, 'GET')).data;
  assert.equal(backup.data.captures.length, 2);
  const staged = (await f.request('/api/backups/preview', { backup })).data;
  assert.equal(staged.counts.captures, 2);
  await f.request('/api/backups/restore', { token: staged.token, confirm: true });
  assert.equal(f.app.store.get('captures', pending.id).projectId, null);
  assert.equal(f.app.store.get('tickets', ticket.id).reviews[0].feedback, 'Looks correct');
  const legacy = structuredClone(backup);
  delete legacy.data.captures;
  for (const ticket of legacy.data.tickets) delete ticket.captureId;
  legacy.sha256 = createHash('sha256')
    .update(JSON.stringify({ createdAt: legacy.createdAt, data: legacy.data, files: legacy.files }))
    .digest('hex');
  const legacyPreview = await f.request('/api/backups/preview', { backup: legacy });
  assert.equal(legacyPreview.status, 200);
  assert.equal(legacyPreview.data.counts.captures, 0);
});

test('iCloud ideas create distinct projects once, retain scope through backup and Trash, and never start workers', async t => {
  const { id, now } = await import('../lib/store.mjs');
  let calls = 0;
  const f = await fixture(t, async () => {
    calls++;
    return completed;
  });
  const existing = await f.project('personal');
  const capture = {
    id: id(),
    workspace: 'personal',
    intent: 'project',
    proposedProjectName: existing.name,
    projectId: null,
    ticketId: null,
    createdProjectId: null,
    text: 'Build something new\nKeep this as project scope.',
    createdAt: now(),
    source: {
      type: 'icloud',
      key: `id:${id()}`,
      fingerprint: 'a'.repeat(64),
      filename: 'idea.txt',
      importedAt: now(),
      projectHint: existing.name,
      warning: ''
    }
  };
  f.app.store.put('captures', capture);
  assert.equal((await f.request(`/api/captures/${capture.id}/convert`, { projectId: existing.id })).status, 400);
  const results = await Promise.all([
    f.request(`/api/captures/${capture.id}/create-project`, { workspace: 'work' }),
    f.request(`/api/captures/${capture.id}/create-project`, {})
  ]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  const project = results.find(r => r.status === 200).data;
  assert.notEqual(project.id, existing.id);
  assert.equal(project.workspace, 'personal');
  assert.equal(project.name, existing.name);
  assert.equal(project.brief, capture.text);
  assert.equal(project.sourceCaptureId, capture.id);
  assert.equal(f.app.store.get('captures', capture.id).createdProjectId, project.id);
  assert.equal(f.app.store.all('tickets').length, 0);
  assert.equal(calls, 0);
  const saved = await f.request('/api/backups', {});
  assert.equal(saved.status, 200);
  const backup = (await f.request(`/api/backups/${saved.data.id}/download`, undefined, 'GET')).data;
  const preview = await f.request(`/api/trash/preview/projects/${project.id}`, undefined, 'GET');
  const removed = await f.request(`/api/projects/${project.id}`, { fingerprint: preview.data.fingerprint }, 'DELETE');
  assert.equal(removed.status, 200);
  assert.equal(f.app.store.all('captures').length, 0);
  assert.equal((await f.request(`/api/trash/${removed.data.id}/restore`, {})).status, 200);
  const staged = await f.request('/api/backups/preview', { backup });
  assert.equal(staged.status, 200);
  assert.equal((await f.request('/api/backups/restore', { token: staged.data.token, confirm: true })).status, 200);
  assert.equal(f.app.store.get('captures', capture.id).createdProjectId, project.id);
  assert.equal(f.app.store.get('projects', project.id).sourceCaptureId, capture.id);
});

test('project captures inherit their project on conversion and reject reassignment', async t => {
  const f = await fixture(t);
  const first = await f.project(),
    second = await f.project();
  const capture = (
    await f.request('/api/captures', { workspace: 'work', projectId: first.id, text: 'Improve this project' })
  ).data;
  assert.equal((await f.request(`/api/captures/${capture.id}/convert`, { projectId: second.id })).status, 409);
  const ticket = await f.request(`/api/captures/${capture.id}/convert`, {});
  assert.equal(ticket.status, 200);
  assert.equal(ticket.data.projectId, first.id);
  assert.equal(ticket.data.requirements, capture.text);
});

test('startup upgrades pending legacy cloud routing, retaining receipts and historical conversions', async t => {
  const { id, now } = await import('../lib/store.mjs');
  const f = await fixture(t),
    project = await f.project();
  const base = {
    workspace: 'work',
    projectId: project.id,
    text: 'Legacy cloud idea',
    createdAt: now(),
    source: {
      type: 'icloud',
      key: `id:${id()}`,
      fingerprint: 'b'.repeat(64),
      projectHint: 'Suggested name',
      warning: 'Old warning'
    }
  };
  const pending = { ...base, id: id(), ticketId: null };
  const historical = { ...base, id: id(), ticketId: (await f.ticket(project.id)).id };
  f.app.store.put('captures', pending);
  f.app.store.put('captures', historical);
  const reopened = createStore(join(f.directory, 'data'));
  try {
    const upgraded = reopened.get('captures', pending.id);
    assert.equal(upgraded.intent, 'project');
    assert.equal(upgraded.projectId, null);
    assert.equal(upgraded.proposedProjectName, 'Suggested name');
    assert.equal(upgraded.source.key, base.source.key);
    assert.equal(upgraded.source.fingerprint, base.source.fingerprint);
    assert.deepEqual(reopened.get('captures', historical.id), historical);
  } finally {
    reopened.close();
  }
});

test('new project planning preserves the full idea and holds draft tickets for explicit review before import', async t => {
  const { id, now } = await import('../lib/store.mjs');
  const { buildPrompt } = await import('../lib/workers.mjs');
  let calls = 0;
  const f = await fixture(t, async args => {
    calls++;
    return {
      summary: 'Goal: a useful garden. Milestones: plan, plant, verify. Assumption: spring planting.',
      tickets: [
        {
          title: 'Plan spring planting',
          requirements: 'Choose plants for this garden; confirm sunlight before planting.',
          acceptance: 'A reviewed planting list',
          phases: ['Plan', 'Verify']
        }
      ]
    };
  });
  const capture = {
    id: id(),
    workspace: 'personal',
    intent: 'project',
    projectId: null,
    ticketId: null,
    text: 'Design my garden\nUse native plants and keep costs low.',
    createdAt: now()
  };
  f.app.store.put('captures', capture);
  const project = (await f.request(`/api/captures/${capture.id}/create-project`, { name: 'Spring garden' })).data;
  const started = await f.request('/api/runs', {
    type: 'scope',
    projectId: project.id,
    provider: 'codex',
    effort: 'medium',
    brief:
      'Map out this project from its full brief and context. Produce a concise project plan and a small set of reviewable draft tickets.',
    allowEdits: false
  });
  assert.equal(started.status, 200);
  const run = await f.wait(started.data.id);
  assert.equal(run.status, 'succeeded');
  assert.equal(run.context.project.brief, capture.text);
  assert.equal(run.allowEdits, false);
  assert.equal(f.app.store.all('tickets').length, 0);
  assert.equal(run.imported, false);
  assert.equal(calls, 1);
  assert.match(
    buildPrompt({ type: 'scope', project, brief: run.brief, allowEdits: false }),
    /milestones and recommended order/
  );
  const drafts = structuredClone(run.result.tickets);
  drafts[0].title = 'My reviewed planting plan';
  const imported = await f.request(`/api/runs/${run.id}/import`, { tickets: drafts });
  assert.equal(imported.status, 200);
  assert.equal(imported.data.tickets[0].projectId, project.id);
  assert.equal(imported.data.tickets[0].title, drafts[0].title);
  assert.equal(imported.data.tickets[0].status, 'inbox');
  assert.equal(f.app.store.get('runs', run.id).imported, true);
  assert.equal(calls, 1);
  assert.equal((await f.request(`/api/runs/${run.id}/import`, { tickets: drafts })).status, 409);
});

test('one rejection restarts Build and Verify automatically, preserving earlier phases, scope, feedback and evidence', async t => {
  const calls = [];
  const f = await fixture(t, async ({ run, prompt }) => {
    calls.push({ run, prompt });
    return completed;
  });
  const project = await f.project(),
    ticket = await f.ticket(project.id, ['Plan', 'Build', 'Verify']);
  await f.request(`/api/tickets/${ticket.id}`, { provider: 'codex' }, 'PATCH');
  await f.finishManually(ticket.id);
  const before = f.app.store.get('tickets', ticket.id);
  const changed = await f.review(ticket.id, {
    decision: 'request_changes',
    feedback: 'The settings button does not work. Fix it and check the interaction.'
  });
  assert.equal(changed.status, 200, JSON.stringify(changed.data));
  assert.equal(changed.data.reviews.at(-1).phaseId, ticket.phases[1].id);
  assert.equal(changed.data.phases[0].status, 'completed');
  assert.equal(changed.data.phases[1].status, 'pending');
  assert.equal(changed.data.phases[2].status, 'pending');
  for (let i = 0; i < 400 && f.app.store.get('tickets', ticket.id).status !== 'review'; i++)
    await new Promise(r => setTimeout(r, 5));
  const after = f.app.store.get('tickets', ticket.id);
  assert.equal(after.status, 'review');
  assert.deepEqual(
    calls.map(c => c.run.phaseName),
    ['Build', 'Verify']
  );
  assert.ok(calls.every(c => c.run.type === 'execute' && c.prompt.includes('The settings button does not work.')));
  assert.equal(after.revision, before.revision);
  assert.equal(after.requirements, before.requirements);
  assert.deepEqual(after.baseline, before.baseline);
  assert.equal(after.decisionReviews?.length ?? 0, 0);
  const queue = f.app.store.get('queue', changed.data.reviews.at(-1).restartQueueId);
  assert.equal(queue.mode, 'continue');
  assert.equal(queue.accessMode, 'inherit');
  assert.equal(queue.status, 'completed');
  assert.equal(queue.rejectionReviewId, after.reviews.at(-1).id);
  assert.equal(
    (
      await f.request(`/api/tickets/${ticket.id}/review`, {
        decision: 'request_changes',
        feedback: 'Duplicate',
        revision: before.revision,
        expectedUpdatedAt: before.updatedAt
      })
    ).status,
    409
  );
  assert.equal(after.reviews.length, 1);
});
test('a reused queue retains an explicit read-only restriction and requests fresh paid approval after rejection', async t => {
  const f = await fixture(t, async () => {
    throw Error('No paid call may start');
  });
  await f.request('/api/queue/settings', { paused: true });
  const project = await f.project(),
    ticket = await f.ticket(project.id, ['Build', 'Verify']);
  await f.request(`/api/tickets/${ticket.id}`, { provider: 'deepseek' }, 'PATCH');
  await f.finishManually(ticket.id);
  await f.request('/api/connections/deepseek', { apiKey: 'fake-rejection-only', model: 'test-paid' });
  await f.request('/api/billing/rates', { rates: [{ model: 'test-paid', inputUsd: 1, outputUsd: 1 }] });
  await f.request(`/api/tickets/${ticket.id}/budget`, { budgetUsd: 1 });
  const current = f.app.store.get('tickets', ticket.id);
  current.phases[1].status = 'pending';
  current.status = 'ready';
  f.app.store.put('tickets', current);
  const job = (await f.request('/api/queue', { ticketId: ticket.id, mode: 'one', accessMode: 'read-only' })).data;
  await f.request(`/api/queue/${job.id}/pause`, {});
  current.phases[1].status = 'completed';
  current.status = 'review';
  f.app.store.put('tickets', current);
  const changed = await f.review(ticket.id, { decision: 'request_changes', feedback: 'Correct the deliverable.' });
  assert.equal(changed.status, 200, JSON.stringify(changed.data));
  assert.equal(changed.data.reviews.at(-1).restartQueueId, job.id);
  const restarted = f.app.store.get('queue', job.id);
  assert.equal(restarted.mode, 'one');
  assert.equal(restarted.accessMode, 'read-only');
  assert.equal(restarted.approval, null);
  await f.request('/api/queue/settings', { paused: false });
  for (let i = 0; i < 300 && f.app.store.get('queue', job.id).status !== 'awaiting_approval'; i++)
    await new Promise(r => setTimeout(r, 5));
  assert.equal(f.app.store.get('queue', job.id).status, 'awaiting_approval');
  assert.equal(f.app.store.all('runs').length, 0);
});

test('queue capacity errors roll back rejection and phase resets together', async t => {
  const f = await fixture(t);
  await f.request('/api/queue/settings', { paused: true });
  const project = await f.project(),
    ticket = await f.ticket(project.id, ['Build', 'Verify']);
  await f.finishManually(ticket.id);
  const before = f.app.store.get('tickets', ticket.id);
  for (let i = 0; i < 100; i++)
    f.app.store.put('queue', {
      id: crypto.randomUUID(),
      ticketId: crypto.randomUUID(),
      status: 'paused',
      reason: 'Capacity fixture',
      updatedAt: new Date().toISOString()
    });
  const response = await f.review(ticket.id, { decision: 'request_changes', feedback: 'Fix the button.' });
  assert.equal(response.status, 400);
  assert.match(response.data.error, /queue is full/i);
  assert.deepEqual(f.app.store.get('tickets', ticket.id), before);
  assert.equal(f.app.store.all('runs').length, 0);
});
