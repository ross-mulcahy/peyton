import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile, symlink, truncate } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { createApp } from '../server.mjs';
import { ownerFileRequest, pendingOwnerFile, ownerFileMarkup } from '../public/owner-file.js';
import { nextStep } from '../public/next-step.js';
import { checkOwnerFile } from '../lib/owner-files.mjs';
import { autoApplicable } from '../lib/autonomy.mjs';
import { decisionAction } from '../public/ui-state.js';
import { assessment } from './decision-helpers.mjs';

// The two requests from the Gmail client run (learning L51), with a stand-in home.
const emlRequest = path => ({
  capability: 'app-testing',
  resource: path,
  actions: ['Read this newsletter export locally', 'Create a sanitized project fixture for offline rendering tests'],
  limits: 'Use only this file for this ticket.'
});
const pngRequest = {
  capability: 'app-testing',
  resource: '/Users/owner/Projects/peyton-work/reports/email-e2e-review/composer.png',
  actions: ['Read the Forward composer screenshot', 'Present the screenshot to Ross in the ticket review'],
  limits: 'Read-only access to this single file.'
};

test('only a request to read one named file gets the one-click Allow', () => {
  assert.deepEqual(ownerFileRequest(pngRequest), { path: pngRequest.resource, name: 'composer.png' });
  assert.equal(ownerFileRequest(emlRequest('/Users/owner/Downloads/🗣️ Anfield boos.eml')).name, '🗣️ Anfield boos.eml');
  for (const resource of [
    '/Users/owner/Downloads',
    '/Users/owner/Downloads/',
    '~/Downloads/a.eml',
    'Downloads/a.eml',
    '/Users/owner/Downloads/*.eml',
    '/Users/owner/../owner/a.eml',
    '/Users/owner/.ssh/id.pem',
    '/Users/owner/.env.txt',
    'Peyton Mail · Gmail message read status',
    '/Users/owner/' + 'x'.repeat(200) + '.eml'
  ])
    assert.equal(ownerFileRequest({ ...pngRequest, resource }), null, resource);
  for (const actions of [
    ['Read the file', 'Send it to the team'],
    ['Read the file', 'Delete it afterwards'],
    ['Upload the screenshot'],
    ['Edit the file in place'],
    ['Create a fixture'],
    []
  ])
    assert.equal(ownerFileRequest({ ...pngRequest, actions }), null, actions.join());
  const ticket = {
    phases: [{ id: 'p', name: 'Build', status: 'pending' }],
    decisionReviews: [{ id: 'r', status: 'ready', proposal: { action: 'authorize', permissionRequest: pngRequest } }]
  };
  assert.equal(pendingOwnerFile(ticket).reviewId, 'r');
  assert.match(
    decisionAction(ticket, ticket.decisionReviews[0].proposal).label,
    /^Allow Peyton to read composer\.png$/
  );
  const markup = ownerFileMarkup({ ...ticket, id: 't"1' });
  assert.match(markup, /data-action="allow-owner-file" data-id="t&quot;1">Allow Peyton to read composer\.png</);
  assert.match(markup, /Read-only, this one file only/);
  assert.equal(nextStep(ticket, { tickets: [], runs: [], projects: [], queue: [] }).ownerFile.name, 'composer.png');
  for (const status of ['pending', 'superseded', 'applied'])
    assert.equal(pendingOwnerFile({ decisionReviews: [{ ...ticket.decisionReviews[0], status }] }), null);
});

test('a one-click file grant is never applied by Peyton at any autopilot level', () => {
  const proposal = assessment({ action: 'authorize', permissionRequest: pngRequest });
  assert.equal(autoApplicable(proposal), false);
  assert.equal(autoApplicable({ ...proposal, action: 'resume' }), false);
});

async function home(t, close = async () => {}) {
  const dir = realpathSync(await mkdtemp(join(tmpdir(), 'peyton-owner-files-')));
  t.after(async () => {
    await close();
    await rm(dir, { recursive: true, force: true });
  });
  const user = join(dir, 'home');
  for (const folder of ['Downloads', 'Library/Mail', '.ssh', 'peyton/data', 'elsewhere'])
    await mkdir(join(user, folder), { recursive: true });
  return { dir, user };
}

test('the file itself is checked: one real file in the home folder, outside private and Peyton folders', async t => {
  const { dir, user } = await home(t);
  const file = join(user, 'Downloads', 'news.eml');
  await writeFile(file, 'Subject: hi\n\nbody');
  const ok = await checkOwnerFile(file, { home: user });
  assert.equal(ok.path, file);
  assert.equal(ok.size, 17);
  assert.equal(ok.sha256, createHash('sha256').update('Subject: hi\n\nbody').digest('hex'));
  await symlink(file, join(user, 'Downloads', 'link.eml'));
  await symlink(join(user, 'Downloads'), join(user, 'linked'));
  await writeFile(join(user, 'Library/Mail/a.eml'), 'x');
  await writeFile(join(user, '.ssh/a.txt'), 'x');
  await writeFile(join(user, 'peyton/data/a.txt'), 'x');
  await writeFile(join(dir, 'outside.txt'), 'x');
  await writeFile(join(user, 'Downloads', 'big.bin'), '');
  await truncate(join(user, 'Downloads', 'big.bin'), 51 * 1024 * 1024);
  for (const [path, reason] of [
    [join(user, 'Downloads', 'missing.eml'), /no longer there/],
    [join(user, 'Downloads'), /not a folder/],
    [join(user, 'Downloads', 'link.eml'), /link/],
    [join(user, 'linked', 'news.eml'), /linked folder/],
    [join(user, 'Library/Mail/a.eml'), /private folders/],
    [join(user, '.ssh/a.txt'), /Hidden, credential/],
    [join(user, 'peyton/data/a.txt'), /Peyton’s own/],
    [join(dir, 'outside.txt'), /home folder/],
    [join(user, 'Downloads', 'big.bin'), /50 MB/],
    ['relative.eml', /full path/]
  ])
    await assert.rejects(checkOwnerFile(path, { home: user, protectedFolders: [join(user, 'peyton')] }), error => {
      assert.match(error.message, reason, path);
      assert.match(error.message, /did not save any access/);
      return true;
    });
});

async function fixture(t, prepare) {
  let app;
  const { user } = await home(t, () => app?.close());
  const request = await prepare(user);
  const dataDir = join(user, 'peyton', 'data');
  let calls = 0;
  const seen = [];
  app = createApp({
    dataDir,
    connectionOptions: { env: {} },
    checkCodex: async () => ({ available: true }),
    ownerFileOptions: { home: user },
    workers: {
      codex: async ({ run }) => {
        seen.push(run);
        if (run.type === 'decision') return assessment();
        return calls++ === 0
          ? {
              outcome: 'needs_input',
              summary: 'I need the file.',
              deliverables: [],
              questions: [],
              permissionRequest: request
            }
          : { outcome: 'completed', summary: 'Rendered the fixture.', deliverables: ['Fixture'], questions: [] };
      }
    }
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${app.server.address().port}`,
    token = (await (await fetch(url + '/api/state')).json()).csrf;
  const req = async (path, body) => {
    const response = await fetch(url + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Peyton-Token': token },
      body: JSON.stringify(body)
    });
    return { status: response.status, data: await response.json() };
  };
  const project = (await req('/api/projects', { name: 'Mail', workspace: 'personal', autonomy: 'L3' })).data;
  const ticket = (
    await req('/api/tickets', {
      projectId: project.id,
      title: 'Render a newsletter',
      requirements: 'Render the supplied newsletter.',
      acceptance: 'It renders.',
      provider: 'codex',
      phases: ['Build']
    })
  ).data;
  const get = () => app.store.get('tickets', ticket.id);
  const until = async predicate => {
    for (let i = 0; i < 400; i++) {
      if (predicate(get())) return get();
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    throw Error('Expected state did not arrive');
  };
  const started = await req('/api/runs', { type: 'execute', ticketId: ticket.id });
  assert.equal(started.status, 200, JSON.stringify(started.data));
  await until(() => app.store.get('runs', started.data.id).status !== 'running');
  const review = (await until(t => t.decisionReviews?.at(-1)?.status === 'ready')).decisionReviews.at(-1);
  const resolve = body => req(`/api/tickets/${ticket.id}/decision-reviews/${review.id}/resolve`, body);
  return { app, user, request, project, get, until, review, resolve, seen };
}

test('one click saves read-only access to exactly that file, records it on the ticket and continues the work', async t => {
  const f = await fixture(t, async user => {
    const file = join(user, 'Downloads', 'news.eml');
    await writeFile(file, 'Subject: hi\n\nbody');
    return emlRequest(file);
  });
  const { user } = f,
    file = f.request.resource;
  assert.equal(f.review.proposal.action, 'authorize');
  assert.match(f.review.proposal.summary, /read news\.eml, a file you supplied/);
  // Even under project autopilot, Peyton does not allow it by itself.
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(f.get().decisionReviews.at(-1).status, 'ready');
  assert.equal(f.app.store.get('projects', f.project.id).permissions?.length ?? 0, 0);
  // A click for a different file than the one on screen saves nothing.
  const wrong = await f.resolve({ resolution: 'approve', ownerFile: join(user, 'Downloads', 'other.eml') });
  assert.equal(wrong.status, 409);
  assert.equal(f.app.store.get('projects', f.project.id).permissions?.length ?? 0, 0);
  const changesBefore = f.get().changeVersion;
  const allowed = await f.resolve({ resolution: 'approve', ownerFile: file });
  assert.equal(allowed.status, 200, JSON.stringify(allowed.data));
  const [grant] = f.app.store.get('projects', f.project.id).permissions;
  assert.equal(grant.capability, 'file-read');
  assert.equal(grant.resource, file);
  assert.deepEqual(grant.actions, ['read']);
  assert.match(grant.limits, /^Read-only\. This one file only: not its folder/);
  assert.deepEqual(grant.file, { size: 17, sha256: createHash('sha256').update('Subject: hi\n\nbody').digest('hex') });
  assert.equal(grant.approvedBy, 'owner');
  assert.equal(grant.approvedVia, 'one_click_file');
  assert.equal(grant.sourceTicketId, f.get().id);
  const ticket = f.get();
  const entry = ticket.changeLog.find(c => c.actor === 'owner_file_access');
  assert.equal(entry.permissionId, grant.id);
  assert.match(entry.text, /read-only: .*news\.eml \(17 bytes, SHA-256 [0-9a-f]{64}\)/);
  // The approval is the decision: no new AI review is started for it.
  assert.equal(ticket.changeVersion, changesBefore);
  assert.equal(ticket.decisionReviews.at(-1).approvedPermissionId, grant.id);
  assert.ok(ticket.decisionReviews.at(-1).continuationQueueId);
  await f.until(t => t.status === 'review');
  const next = f.seen.filter(run => run.type === 'execute').at(-1);
  assert.ok(next.context.projectPermissions.some(p => p.id === grant.id && p.capability === 'file-read'));
  assert.equal((await f.resolve({ resolution: 'approve', ownerFile: file })).status, 409);
});

test('a file in a denied location is refused at the click and nothing is saved', async t => {
  const f = await fixture(t, async user => ({ ...pngRequest, resource: join(user, 'peyton', 'data', 'notes.txt') }));
  const file = f.request.resource;
  await writeFile(file, 'x');
  const refused = await f.resolve({ resolution: 'approve', ownerFile: file });
  assert.equal(refused.status, 400);
  assert.match(refused.data.error, /Peyton’s own source or data/);
  assert.equal(f.app.store.get('projects', f.project.id).permissions?.length ?? 0, 0);
  assert.equal(f.get().decisionReviews.at(-1).status, 'ready');
  assert.equal(f.app.store.all('queue').length, 0);
});
