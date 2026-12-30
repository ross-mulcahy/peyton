import { randomBytes } from 'node:crypto';
import { goalHeaders } from '../goal-deployment.mjs';

import { compareDisplay, visibleCount } from './upgrade-display.mjs';
import { observeReads } from './upgrade-view.mjs';
import { controlLayout, reopenedSave, saveActions, trySave, watchInputs } from './upgrade-save.mjs';
import { isDeepStrictEqual as equal } from 'node:util';

const origin = 'https://upgrade.invalid';
const blocked = () => Error('Private compatibility check unavailable.');

export async function inspectUpgrade(
  release,
  snapshot,
  signal = new AbortController().signal,
  previous = undefined,
  options = undefined
) {
  const salt = randomBytes(32).toString('hex');
  const before = previous && (await trial(previous.release, previous.snapshot, signal, salt, 'convert'));
  const after = await trial(
    release,
    snapshot,
    signal,
    salt,
    previous ? 'convert' : 'read',
    previous ? (options?.tasks ?? []) : undefined,
    options?.brief
  );
  if (!previous) return !!after && (!after.hasContent || visibleCount(after.rows) > 0);
  return compareDisplay(before, after, options);
}

async function trial(release, snapshot, signal, salt, phase, tasks = undefined, brief = undefined) {
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
  let browser;
  const stop = () => browser?.close().catch(() => {});
  timeout.addEventListener('abort', stop, { once: true });
  try {
    if (timeout.aborted || process.env.PWDEBUG || /(?:pw:|\*)/.test(process.env.DEBUG ?? '')) throw blocked();
    const { chromium } = await import('playwright-core');
    browser = await chromium.launch({
      ...(process.platform === 'linux' ? { executablePath: '/usr/bin/chromium' } : { channel: 'chrome' }),
      headless: true,
      chromiumSandbox: true,
      timeout: 15000,
      args: [
        '--host-resolver-rules=MAP * ~NOTFOUND',
        '--disable-background-networking',
        '--disable-crash-reporter',
        '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'
      ]
    });
    if (timeout.aborted) throw blocked();
    const inspect = (copy, action = undefined) =>
      inspectPage(browser, release, copy, timeout, salt, action ? 'reopen' : phase, tasks, action);
    const result = await inspect(snapshot);
    if (!tasks || !result) return result;
    const { initial, actions } = result;
    if (!actions || actions.length > 48) return false;
    // Keep the existing overall time limit. Do not silently sample actions
    // or let a successful Add stand in for another button or row.
    let index = 0,
      failed = false;
    async function worker() {
      while (!failed && index < actions.length) {
        const action = actions[index++];
        const passed = await snapshot.rehearse(copy => inspect(copy, { initial, action, brief }));
        if (!passed) failed = true;
      }
    }
    const workers = await Promise.allSettled(Array.from({ length: Math.min(3, actions.length) }, worker));
    if (workers.some(w => w.status === 'rejected') || timeout.aborted) throw blocked();
    return !failed && initial;
  } finally {
    timeout.removeEventListener('abort', stop);
    if (browser) await browser.close().catch(() => {});
  }
}

async function inspectPage(browser, release, snapshot, timeout, salt, phase, tasks, trial) {
  const name = 'check' + randomBytes(16).toString('hex');
  const written = new Set();
  let edit,
    emptyCollection,
    saved = false,
    failed = false,
    ready = false;
  const reject = () => {
    failed = true;
  };
  const context = await browser.newContext({ offline: true, serviceWorkers: 'block', acceptDownloads: false });
  try {
    if (tasks) await context.addInitScript(watchInputs, name + 'inputs');
    await context.addInitScript(observeReads, { name, state: snapshot.state, collections: snapshot.collections, salt });
    context.on('weberror', reject);
    // Chromium can discard an unread response body on navigation. Only
    // tolerate this for a write the isolated API has already read back.
    const committed = new WeakSet();
    context.on('response', response => {
      if (response.status() === 200 && response.request().method() !== 'GET') committed.add(response.request());
    });
    context.on('requestfailed', request => {
      if (!committed.has(request) || request.failure()?.errorText !== 'net::ERR_ABORTED') reject();
    });
    context.on('console', message => {
      if (message.type() === 'error') reject();
    });
    await context.routeWebSocket('**/*', ws => {
      reject();
      return ws.close();
    });
    await context.route('**/*', async route => {
      try {
        const request = route.request(),
          url = new URL(request.url()),
          path = url.pathname;
        if (
          timeout.aborted ||
          failed ||
          (request.method() !== 'GET' &&
            !(
              ((phase !== 'read' && request.method() === 'PUT') ||
                (phase === 'save' && request.method() === 'DELETE' && edit?.kind === 'remove')) &&
              path.startsWith('/api/') &&
              !url.search
            )) ||
          url.origin !== origin ||
          url.username ||
          url.password
        )
          throw blocked();
        if (path.startsWith('/api/')) {
          const collection = /^\/api\/records\/[a-z][a-z0-9_-]{0,31}$/.test(path);
          if (
            !collection &&
            (url.search ||
              !/^\/api\/(?:state|health|access|observations|records(?:\/[a-z][a-z0-9_-]{0,31}\/[a-z0-9][a-z0-9_-]{0,63})?)$/.test(
                path
              ))
          )
            throw blocked();
          const convert = request.method() !== 'GET';
          if (convert) {
            if (request.headers()['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json')
              throw blocked();
            if (written.has(path) || written.size >= (phase === 'save' ? 1 : 128)) throw blocked();
            written.add(path);
          }
          const response = convert
            ? await snapshot.write(path, request.postDataBuffer(), phase, edit, request.method())
            : await snapshot.handle(new Request(origin + path + url.search, { signal: timeout }));
          if (response.status !== 200) throw blocked();
          if (request.method() === 'DELETE') {
            // An empty final page is not proof that the collection is empty.
            // Query from the start on this branch after the verified archive.
            const group = path.split('/')[3];
            const active = await snapshot.handle(new Request(origin + '/api/records/' + group, { signal: timeout }));
            if (!active.ok) throw blocked();
            const { items, next } = await active.json();
            if (!items.length && next === null) emptyCollection = group;
          }
          if (convert && phase === 'save') saved = true;
          await route.fulfill({
            headers: goalHeaders,
            contentType: 'application/json',
            body: Buffer.from(await response.arrayBuffer())
          });
        } else {
          const asset = release.files.get(path.endsWith('/') ? path + 'index.html' : path);
          if (!asset) throw blocked();
          await route.fulfill({ headers: goalHeaders, contentType: asset[0], body: Buffer.from(asset[1], 'base64') });
        }
      } catch {
        reject();
        await route.abort().catch(() => {});
      }
    });
    const page = await context.newPage();
    context.on('page', reject);
    page.on('crash', reject);
    page.on('download', reject);
    page.on('dialog', dialog => {
      if (phase === 'save' && edit?.kind === 'remove' && dialog.type() === 'confirm')
        return dialog.accept().catch(reject);
      reject();
      return dialog.dismiss().catch(() => {});
    });
    ready = true;
    page.setDefaultTimeout(4000);
    async function open(afterSave = false) {
      written.clear();
      await page.goto(origin + '/', { timeout: 10000 });
      const usable = () =>
        page.evaluate(({ key, afterSave, emptyCollection }) => globalThis[key]?.(afterSave, emptyCollection), {
          key: name,
          afterSave,
          emptyCollection
        });
      const deadline = Date.now() + 4000;
      let opened = false;
      while (!failed && Date.now() < deadline) {
        const result = await usable();
        if (!opened && (!result || !result.rows.length)) {
          const show = page.getByRole('button', { name: /^(?:show|view|open|see)\b/i });
          if ((await show.count()) === 1 && (await show.isEnabled())) {
            opened = true;
            phase = 'read';
            await show.click();
            continue;
          }
        }
        if (result) {
          await page.waitForTimeout(500);
          const evidence = await usable();
          if (!failed && !timeout.aborted && Array.isArray(evidence?.rows)) return evidence;
        }
        await page.waitForTimeout(100);
      }
      return false;
    }
    const initial = await open();
    if (!initial || !tasks) return initial;
    if (written.size) {
      phase = 'reopen';
      const restored = await open();
      if (!restored || !equal(restored.rows, initial.rows)) return false;
    }
    const actions = await saveActions(page, name + 'inputs', tasks, initial);
    if (!trial) return !failed && { initial, actions };
    if (!actions || !equal(trial.initial.rows, initial.rows) || !actions.some(action => equal(action, trial.action)))
      return false;
    const layout = trial.action.kind === 'view' && (await controlLayout(page, name + 'inputs'));
    const attempted = await trySave(page, trial.action, initial, change => {
      edit = change;
      phase = change.kind === 'view' ? 'read' : 'save';
      written.clear();
    });
    if (!attempted) return false;
    if (edit.kind === 'view') {
      await page.waitForTimeout(500);
      const next = await controlLayout(page, name + 'inputs');
      return !failed && equal(layout, next);
    }
    const end = Date.now() + 4000;
    while (!failed && !saved && Date.now() < end) await page.waitForTimeout(50);
    if (!saved || failed) return false;
    await page.waitForTimeout(500);
    phase = 'reopen';
    const reopened = await open(edit.after);
    return !failed && !!reopened && reopenedSave(initial, reopened, trial.action, edit, trial.brief);
  } catch {
    if (!ready || timeout.aborted) throw blocked();
    return false;
  } finally {
    await context.close().catch(() => {});
  }
}
