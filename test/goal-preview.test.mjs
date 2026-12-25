import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, writeFile, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { createPreview } from '../lib/preview.mjs';
import { createProjectsRoutes } from '../lib/server/routes/projects.mjs';
import { NEXT } from '../lib/server/routes/next.mjs';
import { scanFolder, treeFingerprint } from '../lib/ticket-workspace.mjs';
import { temporaryWorkspace } from './temporary-workspace.mjs';

// Inject the same Chrome launch hook as the ticket preview. Capture the actual
// routing handlers without loading untrusted code or opening a listening port.
function mockBrowser() {
  const page = new EventEmitter();
  const browser = new EventEmitter();
  browser.close = async () => {
    browser.closed = true;
    browser.emit('disconnected');
  };
  browser.newContext = async options => {
    browser.options = options;
    return {
      routeWebSocket: (pattern, handler) => {
        assert.equal(pattern, '**/*');
        browser.socket = handler;
      },
      route: (pattern, handler) => {
        assert.equal(pattern, '**/*');
        browser.route = handler;
      },
      newPage: async () => page
    };
  };
  page.goto = async url => {
    browser.url = url;
    browser.onGoto?.();
  };
  browser.request = (path, method = 'GET') =>
    browser.route({
      request: () => ({ url: () => new URL(path, browser.url).href, method: () => method }),
      abort: () => ({ aborted: true }),
      fulfill: response => response
    });
  return browser;
}

async function fixture(t) {
  const { dir, cleanup } = await temporaryWorkspace(t, 'peyton-preview-');
  const project = { id: 'p', workspace: 'personal', goalProject: true, goalWeb: true };
  const path = join(dir, project.id, 'Build');
  await mkdir(join(path, 'web', 'icons'), { recursive: true });
  for (const [file, body] of Object.entries({
    'web/index.html': '<h1>Checked</h1>',
    'web/app.js': 'const answer=42;',
    'web/icons/icon 1.svg': '<svg/>',
    'web/unsupported.py': 'not a preview asset',
    'outside.json': '{}',
    'peyton.browser.json': '{}',
    'app.test.js': 'test suite'
  }))
    await writeFile(join(path, file), body);
  const hash = treeFingerprint(await scanFolder(path, { goal: true }));
  const delivery = {
    path,
    hash,
    receipts: [{ ticketId: 'final', tree: hash }],
    viewports: ['desktop', 'mobile'],
    tests: { status: 'observed', count: 1 }
  };
  const mission = { projectId: project.id, runId: 'mission', status: 'finished', delivery };
  const app = {
    goalRoot: dir,
    hasActive: () => false,
    store: {
      get: (table, id) => {
        assert.equal(table, 'projects');
        assert.equal(id, project.id);
        return structuredClone(project);
      }
    },
    autopilot: { status: () => structuredClone(mission) }
  };
  const browsers = [];
  app.preview = createPreview(app, async () => {
    const browser = mockBrowser();
    browsers.push(browser);
    browser.onGoto = app.onGoto;
    return browser;
  });
  cleanup.defer(() => app.preview.close());
  const route = createProjectsRoutes(app);
  const open = (workspace = 'personal', method = 'POST') => route(method, '/api/goals/p/preview', { workspace });
  return { app, project, mission, delivery, browsers, open, path };
}

test('the goal preview route serves frozen, verified web assets offline in a fresh Chrome context', async t => {
  const { app, open, path, browsers } = await fixture(t);
  assert.equal(await open('personal', 'GET'), NEXT);
  assert.deepEqual(await open(), { opened: true });
  const [browser] = browsers;
  assert.equal(browser.url, 'https://preview.invalid');
  assert.deepEqual(browser.options, { serviceWorkers: 'block', acceptDownloads: false, offline: true });
  assert.equal(browser.request('/').body.toString(), '<h1>Checked</h1>');
  assert.equal(browser.request('/icons/icon%201.svg').contentType, 'image/svg+xml');
  for (const name of [
    '/outside.json',
    '/../outside.json',
    '/%2e%2e/outside.json',
    '/app.test.js',
    '/peyton.browser.json',
    '/unsupported.py',
    '/missing.js'
  ]) {
    assert.equal(browser.request(name).status, 404);
  }
  for (const url of [
    'https://outside.invalid/',
    'http://127.0.0.1:8080/',
    'file:///etc/hosts',
    'https://preview.invalid.example/'
  ]) {
    assert.equal(browser.request(url).aborted, true);
  }
  assert.equal(browser.request('/app.js', 'POST').aborted, true);
  let socketClosed = false;
  browser.socket({
    close: () => {
      socketClosed = true;
    }
  });
  assert.equal(socketClosed, true);
  await writeFile(join(path, 'web', 'app.js'), 'unverified');
  const script = browser.request('/app.js?cache=off');
  assert.equal(script.body.toString(), 'const answer=42;');
  assert.match(script.headers['Content-Security-Policy'], /connect-src 'self'/);
  await assert.rejects(open(), /delivered build has changed/);
  assert.equal(browsers.length, 1);
  await app.preview.close();
  assert.equal(browser.closed, true);
});

test('wrong Space, incomplete evidence, altered delivery or non-web goals never launch Chrome', async t => {
  const { app, open, project, mission, delivery, path, browsers } = await fixture(t);
  await assert.rejects(open('work'), /Space/);
  await assert.rejects(open('unknown'), /Space/);
  app.maintenance = true;
  await assert.rejects(open(), /idle/);
  app.maintenance = false;
  project.goalWeb = false;
  await assert.rejects(open(), /web build/);
  project.goalWeb = true;
  mission.status = 'running';
  await assert.rejects(open(), /web build/);
  mission.status = 'finished';
  for (const patch of [
    { viewports: ['mobile'] },
    { viewports: ['desktop'] },
    { tests: { status: 'zero', count: 0 } },
    { receipts: [{ tree: 'old' }] }
  ]) {
    mission.delivery = { ...delivery, ...patch };
    await assert.rejects(open(), /web build/);
  }
  mission.delivery = delivery;
  await writeFile(join(path, 'outside.json'), 'changed outside web');
  await assert.rejects(open(), /delivered build has changed/);
  await writeFile(join(path, 'outside.json'), '{}');
  await symlink(join(path, 'outside.json'), join(path, 'web', 'link.json'));
  await assert.rejects(open(), /links/);
  assert.equal(browsers.length, 0);
});

test('preview shares one launch lock and closes stale sessions if the receipt changes', async t => {
  const { app, mission, open, browsers } = await fixture(t);
  const request = open();
  await assert.rejects(app.preview.open('ticket', {}), /idle/);
  await request;
  const [first] = browsers;
  app.onGoto = () => {
    mission.runId = 'replaced';
  };
  await assert.rejects(open(), /changed during preview/);
  assert.equal(first.closed, true);
  assert.equal(browsers[1].closed, true);
});
