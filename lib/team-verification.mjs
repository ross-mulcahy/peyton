import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { resilientBrowser } from './browser-recovery.mjs';
import { cloudHandler } from './goal-cloud-api.mjs';
import { privateCheckHost, goalHeaders } from './goal-deployment.mjs';
import { hostedSqlite } from './hosted-app.mjs';
import { previewContract, recordManifest } from './hosted-fields.mjs';
import { webAssets } from './preview.mjs';
import { scanFolder } from './ticket-workspace.mjs';

// Repeat only assertions about entered text that the app itself promises to
// show on a fresh page. An editor-only success message is not a shared field.
function viewerJourney(steps, data) {
  const values = new Set(
    steps
      .filter(s => s.action === 'fill')
      .map(s => s.value.trim())
      .filter(Boolean)
  );
  const reload = steps.findLastIndex(s => s.action === 'reload');
  if (reload < 0) return [];
  const saved = new Set();
  JSON.stringify(data, (_key, value) => {
    if (['string', 'number'].includes(typeof value) && values.has(String(value))) saved.add(String(value));
    return value;
  });
  const result = [],
    navigation = [];
  for (const step of steps.slice(reload + 1)) {
    if (step.action === 'click' && /^nav-[a-z0-9_-]+$/.test(step.testId)) {
      navigation.push(step);
      continue;
    }
    if (['click', 'fill', 'press', 'select', 'check', 'uncheck'].includes(step.action)) break;
    if (step.action !== 'text') continue;
    // A formatted identifier may include a label. Never match fragments
    // of a different identifier (for example 102 in 1020).
    if (
      saved.has(step.value) ||
      step.value.split(/[^\p{L}\p{N}_-]+/u).some(token => token.length >= 3 && saved.has(token))
    )
      result.push(...navigation.splice(0), step);
  }
  return result;
}

// Disposable SQL, a fresh owner and real one-use invitations. Never pass a
// credential to the page, the trace recorder or the verification report.
export async function verifyTeam(config, options, browser) {
  const db = new DatabaseSync(':memory:');
  const owner = randomBytes(32).toString('hex');
  const recovery = [];
  const retries = () => (recovery.length ? { recovery } : {});
  const result = { kind: 'team-workflow', name: 'Team access and shared changes', passed: false };
  let stage = 'Preparing separate team sessions';
  const require = ok => {
    if (!ok) throw Error(stage);
  };
  try {
    const bytes = new Map();
    const files = webAssets(await scanFolder(options.root, { goal: true, capture: bytes }), bytes);
    const host = privateCheckHost(files);
    const digest = createHash('sha256').update(owner).digest('hex');
    const handle = cloudHandler(
      hostedSqlite(db),
      'test',
      digest,
      1024,
      previewContract(files.get(recordManifest)?.body)
    );
    const ownerHeaders = { 'X-Workspace': owner };
    async function request(headers, path, status, body = undefined, method = body ? 'POST' : 'GET') {
      options.signal.throwIfAborted();
      const response = await handle(
        new Request(host.url + path, {
          method,
          headers: { Origin: host.url, 'Content-Type': 'application/json', ...headers },
          body: JSON.stringify(body)
        })
      );
      require(response.status === status);
      return response;
    }
    const invite = async role => {
      const { member, code } = await (
        await request(ownerHeaders, '/api/members', 200, { action: 'invite', role, name: role })
      ).json();
      const unlocked = await request({}, '/api/unlock', 200, { code });
      const headers = { Cookie: unlocked.headers.get('set-cookie').split(';')[0] };
      await request({}, '/api/unlock', 401, { code });
      require((await (await request(headers, '/api/access', 200)).json()).role === role);
      await request(headers, '/api/members', 401);
      return { id: member.id, headers };
    };
    await request({}, '/api/state', 401);
    const editor = await invite('editor'),
      viewer = await invite('viewer'),
      peer = await invite('editor');
    let latest,
      failed = false,
      viewerRead = false,
      writes = 0;
    async function exercise(actor, screen, steps) {
      options.onEvent({ type: 'status', text: stage });
      const teamHost = {
        ...host,
        // Team writes use the invited actor's access and their own proof.
        // A rejected write here must always fail the handoff.
        privateState: false,
        async route(route) {
          const req = route.request(),
            url = new URL(req.url());
          if (url.origin !== host.url) return route.abort();
          if (!url.pathname.startsWith('/api/') || url.pathname === '/api/observations') return host.route(route);
          try {
            const method = req.method();
            const headers = new Headers(req.headers());
            headers.set('Cookie', actor.headers.Cookie);
            const response = await handle(
              new Request(url, { method, headers, body: req.postDataBuffer() ?? undefined })
            );
            const body = Buffer.from(await response.arrayBuffer());
            if (actor === viewer && latest && method === 'GET' && response.ok) {
              const { path, row } = latest;
              if (url.pathname === path) viewerRead ||= isDeepStrictEqual(JSON.parse(body.toString('utf8')), row);
              else if (row.id && url.pathname + '/' + row.id === path)
                viewerRead ||= JSON.parse(body.toString('utf8')).items?.some(item => isDeepStrictEqual(item, row));
            } else if (method !== 'GET') {
              if (actor !== editor || !response.ok) failed = true;
              else {
                latest = { path: url.pathname, row: JSON.parse(body.toString('utf8')) };
                writes++;
              }
            }
            return await route.fulfill({
              status: response.status,
              headers: goalHeaders,
              contentType: 'application/json',
              body
            });
          } catch {
            failed = true;
            return route.abort().catch(() => {});
          }
        }
      };
      const replay = await resilientBrowser(
        browser,
        { ...config, viewports: config.viewports.filter(v => v.name === screen), steps },
        {
          ...options,
          teamHost,
          monitorOnly: true,
          requireVisibleText: actor === viewer,
          measureLayout: false,
          requireOutcome: actor === editor
        }
      );
      for (const { at, delayMs } of replay.recovery ?? []) recovery.push({ screen, at, delayMs });
      const miss = replay.checks?.findIndex(step => !step.passed);
      if (miss >= 0) stage += ' at step ' + (miss + 1);
      require(!failed && replay.passed && replay.viewports?.some(v => v.name === screen && v.passed));
    }
    stage = 'Completing the desktop task as an invited editor';
    await exercise(editor, 'desktop', config.steps);
    const assertions = latest && !latest.row.archived ? viewerJourney(config.steps, latest.row.data) : [];
    const sharedTextChecks = assertions.filter(s => s.action === 'text').length;
    stage = 'Opening the shared result as a mobile viewer';
    await exercise(viewer, 'mobile', [
      { action: 'visible', selector: 'body', name: 'Open viewer page' },
      ...assertions
    ]);
    if (sharedTextChecks) require(viewerRead);
    // A read-only journey may exercise no save at all. In that case run an
    // explicit service check and never credit the product with an observed save.
    stage = 'Checking shared changes and conflicting edits';
    if (!latest) {
      const body = { revision: 0, data: { task: 'Synthetic handoff' } };
      latest = {
        path: '/api/state',
        row: await (await request(editor.headers, '/api/state', 200, body, 'PUT')).json()
      };
    }
    const { path, row } = latest;
    const read = async actor => (await request(actor.headers, path, 200)).json();
    require(Number.isSafeInteger(row.revision) && row.revision > 0 && isDeepStrictEqual(await read(viewer), row));
    await request(viewer.headers, path, 403, { revision: row.revision, data: {} }, 'PUT');
    await request(peer.headers, path, 409, { revision: row.revision - 1, data: {} }, 'PUT');
    require(isDeepStrictEqual(await read(peer), row));
    stage = 'Checking that revoked access stays closed';
    await request(ownerHeaders, '/api/members', 200, { action: 'revoke', id: editor.id });
    await request(editor.headers, path, 401);
    await request(editor.headers, path, 401, { revision: row.revision, data: {} }, 'PUT');
    require(isDeepStrictEqual(await read(viewer), row));
    const scope = assertions.length
      ? 'Shared text visible on mobile'
      : writes
        ? 'Shared save read back'
        : 'Sample save only';
    return {
      ...result,
      ...retries(),
      passed: true,
      name: scope + ' · viewer restrictions, conflicting edits and revoked access checked',
      writes,
      sharedTextChecks
    };
  } catch {
    options.signal.throwIfAborted();
    return { ...result, ...retries(), error: stage + ' failed.' };
  } finally {
    db.close();
  }
}
