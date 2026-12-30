import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { join } from 'node:path';
import { createStore, id, now } from '../lib/store.mjs';
import { initializeSite, openSite } from '../lib/hosted-app.mjs';
import { servePrivateSite } from '../lib/hosted-server.mjs';
import { openPrivateBrowser } from '../lib/server/site-browser.mjs';
import { privateSaveHealth, privateSaveObserver, saveSample } from '../lib/private-roadmap.mjs';
import { saveWarning } from '../public/save-warning.js';
import { temporaryWorkspace } from './temporary-workspace.mjs';

async function fixture(t, weekly = true, unavailable = false) {
  const { dir, cleanup } = await temporaryWorkspace(t, 'peyton-save-checks-');
  const store = createStore(join(dir, 'temporary'));
  cleanup.defer(() => store.close());
  const projectId = id(),
    workspace = 'personal',
    folder = join(dir, 'private');
  const origin = 'https://' + projectId + '.invalid';
  initializeSite(folder, origin);
  const site = openSite(folder);
  cleanup.defer(() => site.close());
  const latest = { id: 'project-objective:' + id(), runId: id(), tree: id() };
  const files = new Map([['/index.html', { body: Buffer.from('<main>Journal</main>'), contentType: 'text/html' }]]);
  const release = await site.publish(files, site.pointer(), latest, async () => {});
  const row = store.put('local_settings', {
    ...latest,
    projectId,
    workspace,
    release,
    status: 'delivered',
    provider: 'codex',
    grantId: null,
    proof: [{ tree: latest.tree }],
    ...(weekly ? { ownership: { weeklySince: now(), renew: true } } : {})
  });
  const record = store.put('local_settings', {
    id: 'project-site:' + projectId,
    projectId,
    workspace,
    active: release,
    status: 'healthy',
    objectiveId: latest.id
  });
  const notifications = [];
  const observeSave = privateSaveObserver(store, projectId, site, input => notifications.push(input));
  const listener = await servePrivateSite({
    ...site,
    observeSave,
    current() {
      const active = site.current();
      if (!unavailable) return active;
      return {
        ...active,
        handle: request => (request.method === 'PUT' ? new Response(null, { status: 503 }) : active.handle(request))
      };
    }
  });
  cleanup.defer(() => listener.close());
  // Exercise the real private session, request bridge, socket and storage.
  // Only the browser route callback is supplied in place of a window.
  async function editor() {
    let intercept;
    const context = {
      routeWebSocket() {},
      route(_, fn) {
        intercept = fn;
      },
      newPage: async () => ({ goto: async () => ({ ok: () => true }), once() {} })
    };
    await openPrivateBrowser(
      site,
      listener,
      () => true,
      async () => ({ newContext: async () => context }),
      observeSave
    );
    return async (revision, value, path = '/api/state') => {
      let code;
      const body = revision === undefined ? null : Buffer.from(JSON.stringify({ revision, data: { note: value } }));
      await intercept({
        request: () => ({ url: () => origin + path, method: () => (body ? 'PUT' : 'GET'), postDataBuffer: () => body }),
        fulfill: r => {
          code = r.status;
        },
        abort: () => {
          code = 'aborted';
        }
      });
      return code;
    };
  }
  async function socket(authenticated, payload = 'x'.repeat(24577)) {
    let cookie = '';
    if (authenticated) {
      const { code } = await site.admin('session', {});
      const result = await site.current().handle(
        new Request(origin + '/api/unlock', {
          method: 'POST',
          headers: { origin, 'Content-Type': 'application/json' },
          body: JSON.stringify({ code })
        })
      );
      cookie = result.headers.get('set-cookie').split(';')[0];
    }
    return new Promise((resolve, reject) => {
      const req = request(
        {
          socketPath: listener.path,
          path: '/api/state',
          method: 'PUT',
          headers: { host: new URL(origin).host, origin, cookie, 'Content-Type': 'application/json' }
        },
        res => {
          res.resume();
          res.on('end', () => resolve(res.statusCode));
        }
      );
      req.on('error', reject);
      req.end(payload);
    });
  }
  return {
    editor,
    socket,
    store,
    record,
    notifications,
    sample: () => saveSample(store, row, Date.now()),
    health: (changes = {}) => privateSaveHealth(store, { ...record, ...changes })
  };
}

test('oversized browser writes are counted exactly once and warn even without weekly enrollment', async t => {
  const f = await fixture(t, false);
  const save = await f.editor();
  assert.equal(await save(0, 'x'.repeat(24576)), 413);
  const health = f.health();
  assert.equal(health.attempts, 1);
  assert.equal(health.rejected, 1);
  assert.equal(health.oversized, 1);
  assert.equal(f.notifications.length, 1);
  assert.match(f.notifications[0].message, /size limit/);
  assert.match(String(saveWarning({ saveHealth: health })), /role="alert".*too large to save/s);
  assert.ok(Date.parse(health.lastFailureAt));
  assert.equal(f.health({ workspace: 'work' }), undefined);
  assert.equal(f.health({ active: 'other' }), undefined);
  assert.equal(f.health({ objectiveId: 'other' }), undefined);
  assert.equal(
    f.store.all('local_settings').some(s => s.id.startsWith('private-saves:')),
    false
  );
  assert.equal(await save(0, 'x'.repeat(20000)), 200);
  assert.equal(f.health().nearLimit, true);
  assert.equal(f.health().oversized, 1);
});

test('both private byte limits count only authorized refusals and never store the values', async t => {
  const f = await fixture(t);
  const save = await f.editor();
  assert.equal(await f.socket(false), 413);
  assert.equal(f.sample().attempts, 0);
  assert.equal(await f.socket(true), 413);
  assert.equal(f.sample().attempts, 1);
  assert.equal(await save(0, 'SYNTHETIC-ONLY'.repeat(700), '/api/records/notes/privateitem'), 413);
  assert.equal(f.sample().attempts, 2);
  assert.equal(await save(0, 'x'.repeat(24576)), 413);
  assert.deepEqual(f.sample(), { attempts: 3, succeeded: 0, conflicts: 0, days: 1 });
  assert.equal(f.health().oversized, 3);
  assert.doesNotMatch(JSON.stringify(f.store.all('local_settings')), /SYNTHETIC-ONLY|privateitem|cookie|headers/i);
});

test('a later merge counts as one successful edit and preserves both drafts', async t => {
  const f = await fixture(t);
  const first = await f.editor(),
    second = await f.editor();
  assert.equal(await first(0, 'Order spindle'), 200);
  assert.equal(await second(0, 'Repair pump'), 409);
  assert.equal(f.sample().conflicts, 1);
  assert.equal(await second(), 200);
  assert.equal(await second(1, 'Order spindle and Repair pump'), 200);
  assert.deepEqual(f.sample(), { attempts: 2, succeeded: 2, conflicts: 0, days: 1 });
  assert.equal(f.health().resolved, 1);
  assert.equal(f.health().conflicts, 0);
  assert.equal(String(saveWarning({ saveHealth: f.health() })), '');
  assert.doesNotMatch(JSON.stringify(f.store.all('local_settings')), /Order spindle|Repair pump|cookie|headers/i);
});

test('a record merge is credited only to the same record after reading its current revision', async t => {
  const f = await fixture(t);
  const a = await f.editor(),
    b = await f.editor();
  for (const [name, note, resolve] of [
    ['merged', 'First + Second', true],
    ['partial', 'First', false],
    ['overwritten', 'Second', false],
    ['blind', 'First + Second', false]
  ]) {
    const path = '/api/records/notes/' + name;
    const before = f.health()?.resolved ?? 0;
    assert.equal(await a(0, 'First', path), 200);
    assert.equal(await b(0, 'Second', path), 409);
    if (name !== 'blind') assert.equal(await b(undefined, undefined, path), 200);
    assert.equal(await b(1, note, path), 200);
    assert.equal(f.health().resolved, before + Number(resolve));
  }
  assert.deepEqual(f.sample(), { attempts: 11, succeeded: 8, conflicts: 3, days: 1 });
});

test('a different session, resource or write without both versions cannot hide a conflict', async t => {
  const f = await fixture(t);
  const first = await f.editor(),
    second = await f.editor();
  assert.equal(await first(0, 'Order spindle'), 200);
  assert.equal(await second(0, 'Repair pump'), 409);
  assert.equal(await second(), 200);
  assert.equal(await second(0, 'Order spindle and Repair pump', '/api/records/notes/different'), 200);
  assert.equal(f.sample().conflicts, 1);
  assert.equal(await first(1, 'Order spindle and Repair pump'), 200);
  assert.equal(f.sample().conflicts, 1);
  assert.equal(await second(), 200);
  assert.equal(await second(2, 'Discarded both'), 200);
  assert.equal(f.sample().conflicts, 1);
  assert.equal(f.health().resolved, 0);
});

test('large individual records and malformed writes count as rejected saves', async t => {
  const f = await fixture(t);
  const save = await f.editor();
  assert.equal(await save(0, 'x'.repeat(8192), '/api/records/notes/backup'), 413);
  assert.equal(await save(-1, 'invalid revision'), 400);
  assert.deepEqual(f.sample(), { attempts: 2, succeeded: 0, conflicts: 0, days: 1 });
  assert.equal(f.health().rejected, 2);
  assert.equal(f.health().oversized, 1);
});

test('one lossless merge clears every identical stale attempt without concealing a different draft', async t => {
  const f = await fixture(t);
  const first = await f.editor(),
    second = await f.editor();
  assert.equal(await first(0, 'Check filters'), 200);
  assert.equal(await second(0, 'An unrelated edit'), 409);
  for (let n = 0; n < 3; n++) assert.equal(await second(0, 'Inspect hoses'), 409);
  assert.equal(f.health().conflicts, 4);
  assert.equal(await second(), 200);
  assert.equal(await second(1, 'Check filters and Inspect hoses'), 200);
  assert.deepEqual(f.sample(), { attempts: 3, succeeded: 2, conflicts: 1, days: 1 });
  assert.equal(f.health().resolved, 3);
  assert.equal(f.health().conflicts, 1);
});

test('a storage outage counts a refused private save only for a verified editor', async t => {
  const f = await fixture(t, true, true);
  const body = JSON.stringify({ revision: 0, data: { note: 'Synthetic maintenance reminder' } });
  assert.equal(await f.socket(false, body), 503);
  assert.equal(f.sample().attempts, 0);
  assert.equal(await f.socket(true, body), 503);
  assert.deepEqual(f.sample(), { attempts: 1, succeeded: 0, conflicts: 0, days: 1 });
  assert.equal(f.health().rejected, 1);
  assert.equal(f.health().oversized, 0);
  assert.equal(f.notifications.length, 1);
});
