import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile, symlink, rm, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryWorkspace } from './temporary-workspace.mjs';
import { collectSource, repository, program, sourceFile, scanSource } from '../lib/source-repository.mjs';
import { createSourceControl } from '../lib/source-control.mjs';
import { validateDestination } from '../lib/private-github.mjs';
import { createWorkspace } from '../lib/ticket-workspace.mjs';
import { sourceView } from '../public/source-control.js';

async function fixture(t) {
  const { dir } = await temporaryWorkspace(t, 'peyton-history-');
  const dataDir = join(dir, 'data'),
    path = join(dir, 'notes');
  await mkdir(dataDir);
  await mkdir(path);
  const p = {
    id: 'project',
    workspace: 'work',
    name: 'Journal',
    path,
    folderAccess: { path, mode: 'read-write' },
    integration: true,
    autonomy: 'L4'
  };
  const tickets = [];
  const app = {
    dataDir,
    store: { get: () => p, all: table => (table === 'projects' ? [p] : table === 'tickets' ? tickets : []) },
    projectPath: async x => x,
    hasActive: () => false
  };
  await writeFile(join(path, 'app.js'), 'original');
  const target = join(dir, 'origin.git');
  await program('/usr/bin/git', ['init', '--bare', '--initial-branch=main', target], dir);
  const transport = {
    online: true,
    count: 0,
    connect: async () => ({ id: 3, fullName: 'owner/peyton-notes' }),
    async push(repo, binding, heads) {
      assert.equal(binding.id, 3);
      if (!transport.online) throw Error('offline');
      await scanSource(repo.root, repo.root, true);
      await repo.git(
        'push',
        '--atomic',
        target,
        ...Object.entries(heads).map(([name, sha]) => sha + ':refs/heads/' + name)
      );
      transport.count++;
    }
  };
  const source = createSourceControl(app, transport);
  const act = (action, body = {}) => source.action(p.id, { action, ...body });
  const connect = () => act('connect', { owner: 'owner', path: p.path, name: 'peyton-notes' });
  const git = (...args) => program('/usr/bin/git', args, target);
  return { app, dataDir, path, tickets, p, source, act, connect, git, transport };
}
test('source scope excludes credentials, mail, generated output, personal data and nested VCS metadata', async t => {
  const { path, dataDir } = await fixture(t);
  for (const name of [
    '.env',
    'outside.pem',
    'credentials.json',
    'tokens.js',
    '.git/hooks/test.sh',
    'README.private.md',
    'build/test.js',
    'real-emails/body.html',
    'email.eml',
    'PROJECT_CONTEXT.md',
    '../escape.js',
    '.github/workflows/test.yml',
    'private/test.swift'
  ])
    assert.equal(sourceFile(name), false, name);
  for (const name of ['app.js', 'new/test.py', 'site/index.html', 'package.json', '.gitignore'])
    assert.ok(sourceFile(name), name);
  await symlink(join(path, 'app.js'), join(path, 'link.js'));
  await writeFile(join(path, 'inbox.eml'), 'personal');
  assert.deepEqual([...(await collectSource(path, dataDir)).files.keys()], ['app.js']);
  await writeFile(join(path, '.gitignore'), 'ignored.js\n');
  await writeFile(join(path, 'ignored.js'), 'local configuration');
  assert.equal((await collectSource(path, dataDir)).files.has('ignored.js'), false);
  await writeFile(join(path, 'app.js'), 'recipient: real@example.org.eu');
  await assert.rejects(collectSource(path, dataDir), /personal detail/);
  const fake = 'dummy-' + 'random-credential-value';
  await writeFile(join(dataDir, 'connections.private.json'), JSON.stringify({ provider: { apiKey: fake } }));
  await writeFile(join(path, 'app.js'), Buffer.from(fake).toString('base64'));
  await assert.rejects(collectSource(path, dataDir), /credential/);
});
test('private repository identity is pinned, refuses public, forks, renames and replacements', () => {
  const r = { id: 3, private: true, visibility: 'private', owner: { login: 'owner' }, full_name: 'owner/peyton-notes' };
  const pinned = validateDestination(r, 'owner', 'peyton-notes', null);
  for (const changes of [
    { private: false },
    { visibility: 'public' },
    { id: 4 },
    { archived: true },
    { fork: true },
    { full_name: 'owner/other' },
    { owner: { login: 'new' } }
  ])
    assert.throws(() => validateDestination({ ...r, ...changes }, 'owner', 'peyton-notes', pinned), /privacy/);
});
test('local history, offline retries across restart, pause, identical snapshots and divergent refs', async t => {
  const { app, path, p, act, source, connect, transport, git } = await fixture(t);
  await program('/usr/bin/git', ['init', '.'], path);
  await program('/usr/bin/git', ['add', 'app.js'], path);
  const first = await connect();
  assert.equal(first.pending, false);
  assert.equal(first.history.length, 1);
  assert.equal(first.heads.workspace, first.heads.main);
  assert.equal(await git('show', 'main:app.js'), 'original');
  assert.equal((await act('sync')).history.length, 1);
  assert.equal(transport.count, 1);
  transport.online = false;
  await writeFile(join(path, 'app.js'), 'new content');
  const pending = await act('sync');
  assert.ok(pending.pending);
  assert.ok(pending.error);
  assert.equal(await git('show', 'workspace:app.js'), 'original');
  assert.equal(await program('/usr/bin/git', ['show', ':app.js'], path), 'original');
  await source.close();
  transport.online = true;
  const restarted = createSourceControl(app, transport);
  await restarted.tick();
  assert.equal(await git('show', 'workspace:app.js'), 'new content');
  assert.equal(await git('show', 'main:app.js'), 'original');
  await restarted.action(p.id, { action: 'pause' });
  await rm(join(path, 'app.js'));
  await writeFile(join(path, 'next.js'), 'next');
  await restarted.tick();
  assert.equal(transport.count, 2);
  await restarted.action(p.id, { action: 'resume' });
  assert.equal(await git('ls-tree', '--name-only', 'workspace'), 'next.js');
  const tip = await git('rev-parse', 'workspace');
  const diverged = await git('commit-tree', 'workspace^{tree}', '-p', tip, '-m', 'External edit');
  await git('update-ref', 'refs/heads/workspace', diverged, tip);
  await writeFile(join(path, 'next.js'), 'newer');
  await restarted.tick();
  assert.equal(await git('rev-parse', 'workspace'), diverged);
  assert.ok((await restarted.action(p.id, { action: 'status' })).pending);
});
test('failed edits stay on ticket branches. Only an independently verified L4 candidate advances stable history', async t => {
  const { p, source, git, tickets, connect, dataDir, path, act } = await fixture(t);
  const start = await connect();
  const copy = await createWorkspace({ dataDir, projectId: p.id, ticketId: 'abcde', folder: path });
  const ticket = {
    id: 'abcde',
    status: 'review',
    revision: 2,
    projectId: p.id,
    workspace: 'work',
    questions: [],
    phases: [{ status: 'completed' }],
    workCopy: { ...copy, folder: path, status: 'active' }
  };
  tickets.push(ticket);
  const view = { ...p, projectFolder: path, path: copy.path, folderAccess: { path: copy.path, mode: 'read-write' } };
  await source.checkpoint(view, ticket, 'Before edit', 'one');
  await writeFile(join(copy.path, 'app.js'), 'failed');
  await source.checkpoint(view, ticket, 'Failed attempt', 'one');
  await source.integration(p, [ticket], null, false);
  await source.tick();
  assert.equal(await git('show', 'peyton/PT-abcde:app.js'), 'failed');
  assert.equal(await git('rev-parse', 'main'), start.heads.main);
  await writeFile(join(copy.path, 'app.js'), 'fixed');
  const snap = await source.candidate(p, copy.path);
  await source.integration(p, [ticket], snap, true);
  assert.equal((await act('status')).heads.main, start.heads.main);
  ticket.verified = { revision: 2 };
  await source.integration(p, [ticket], snap, true);
  await source.tick();
  assert.equal(await git('show', 'main:app.js'), 'fixed');
  assert.equal(await git('rev-parse', 'main'), await git('rev-parse', 'development'));
  assert.equal(await readFile(join(path, 'app.js'), 'utf8'), 'original');
  await source.integration(p, [], await source.candidate(p, path), true);
  assert.match((await act('status')).integration.message, /earlier unaccepted/);
  assert.equal(ticket.status, 'review');
});
test('restore rejects new edits, recreates deleted source, leaves excluded data alone and records a forward commit', async t => {
  const { act, connect, path, git } = await fixture(t);
  const first = await connect();
  await rm(join(path, 'app.js'));
  await writeFile(join(path, 'new.js'), 'new');
  await writeFile(join(path, 'customer.eml'), 'private');
  const next = await act('sync');
  const req = { sha: first.heads.workspace, expected: next.heads.workspace, expectedMain: next.heads.main };
  await writeFile(join(path, 'new.js'), 'local edits');
  await assert.rejects(act('restore', req), /New local edits/);
  await writeFile(join(path, 'new.js'), 'new');
  const final = await act('restore', req);
  assert.notEqual(final.heads.workspace, first.heads.workspace);
  assert.equal(await git('rev-parse', 'workspace^'), next.heads.workspace);
  assert.equal(await readFile(join(path, 'customer.eml'), 'utf8'), 'private');
  assert.equal(await readFile(join(path, 'app.js'), 'utf8'), 'original');
  await assert.rejects(readFile(join(path, 'new.js')), /ENOENT/);
});
test('suspicious files stop commits and folder replacement cannot inherit sync authority', async t => {
  const { path, act, connect, transport, dataDir, p } = await fixture(t);
  const initial = await connect();
  await writeFile(join(path, 'extra.js'), 'contact: someone@customer.email');
  const held = await act('sync');
  assert.match(held.holds.workspace, /held/);
  assert.equal(held.heads.workspace, initial.heads.workspace);
  assert.equal(transport.count, 1);
  const repo = await repository(dataDir, p.id);
  assert.equal(await repo.git('ls-tree', '--name-only', 'workspace'), 'app.js');
  await rename(path, path + '-old');
  await mkdir(path);
  await assert.rejects(act('sync'), /folder or workspace changed/);
});
test('source view shows destination, pending changes, branch and guarded restore with escaped text', () => {
  const ui = String(
    sourceView(
      { path: '/notes', folderAccess: { mode: 'read-write', path: '/notes' } },
      {
        remote: { fullName: 'owner/peyton-notes' },
        pending: true,
        heads: { 'peyton/PT-abcde': '1234' },
        history: [{ sha: '1234', subject: '<b>bad</b>' }],
        holds: {}
      }
    )
  );
  assert.match(ui, /Sync pending/);
  assert.match(ui, /PT-ABCDE/);
  assert.match(ui, /Confirm restore/);
  assert.match(ui, /&lt;b&gt;/);
  assert.doesNotMatch(ui, /<b>/);
});

test('L4 builds a dependent copy from multiple checked prerequisites without accepting either', async t => {
  const { createStore } = await import('../lib/store.mjs');
  const { prepareWorkspace } = await import('../lib/ticket-folder.mjs');
  const { dir, cleanup } = await temporaryWorkspace(t, 'peyton-source-deps-');
  const dataDir = join(dir, 'store'),
    path = join(dir, 'notes');
  await mkdir(path);
  const names = ['one.js', 'two.js'];
  for (const name of names) await writeFile(join(path, name), 'original');
  await mkdir(dataDir);
  const app = {
    dataDir,
    store: createStore(dataDir),
    queue: { preferences: () => ({ paused: false }) },
    projectPath: async x => x,
    verificationOptions: {
      commandImpl: async (_, { root }) => {
        const passed = (await Promise.all(names.map(n => readFile(join(root, n), 'utf8')))).every(
          (v, i) => v === names[i]
        );
        return { passed, log: '2 tests', exitCode: passed ? 0 : 1 };
      }
    }
  };
  app.sourceControl = createSourceControl(app);
  cleanup.defer(() => app.store.close());
  const project = app.store.put('projects', {
    id: 'notes',
    name: 'Notes',
    workspace: 'work',
    path,
    isolation: 'ticket',
    integration: true,
    autonomy: 'L4',
    updatedAt: new Date().toISOString(),
    folderAccess: { path, mode: 'read-write' },
    testProfile: {
      enabled: true,
      version: 1,
      sources: names,
      commands: [{ name: 'Tests', kind: 'test', argv: ['test'] }]
    }
  });
  const tickets = [];
  for (const name of names) {
    const t = app.store.newTicket(project, { title: name });
    const copy = await createWorkspace({ folder: path, dataDir, projectId: project.id, ticketId: t.id });
    await writeFile(join(copy.path, name), name);
    tickets.push(
      app.store.put('tickets', {
        ...t,
        status: 'review',
        verified: { revision: t.revision },
        phases: t.phases.map(p => ({ ...p, status: 'completed' })),
        workCopy: { ...copy, status: 'active', folder: path }
      })
    );
  }
  const ticket = { ...app.store.newTicket(project, { title: 'Join' }), dependencies: tickets.map(t => t.id) };
  const workspace = await prepareWorkspace({ dataDir, project, ticket, tickets, app });
  assert.ok(workspace.combinedFingerprint);
  for (const n of names) {
    assert.equal(await readFile(join(workspace.path, n), 'utf8'), n);
    assert.equal(await readFile(join(path, n), 'utf8'), 'original');
  }
  const status = await app.sourceControl.action(project.id, { action: 'status' });
  assert.ok(status.integration.passed, status.integration.message);
  assert.notEqual(status.heads.main, status.heads.workspace);
  assert.equal(app.store.all('tickets').filter(t => t.status === 'done').length, 0);
});
