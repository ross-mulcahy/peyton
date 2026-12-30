import { randomBytes } from 'node:crypto';
import { goalHeaders } from '../goal-deployment.mjs';

import { observeReads } from './upgrade-view.mjs';
import { trySave } from './upgrade-save.mjs';
import { isDeepStrictEqual as equal } from 'node:util';

const origin = 'https://upgrade.invalid';
const blocked = () => Error('Private compatibility check unavailable.');
const visibleCount = view => view.rows.reduce((total, row) => total + row.values.length, 0);
function contains(rows, subset) {
  let index = 0;
  for (const row of rows) if (equal(row, subset[index])) index++;
  return index === subset.length;
}

// Only an intended presentation change can go to the owner. A write that
// loses data or a changed selection can never reach this decision.
function compare(before, after, brief) {
  if (!after) return false;
  if (!before) return visibleCount(after) > 0 && { kind: 'baseline', before: null, after: visibleCount(after) };
  if (equal(before.rows, after.rows) && (before.rows.length || !before.hasContent || before.screen === after.screen))
    return true;
  const summary = { before: visibleCount(before), after: visibleCount(after) };
  if (
    /\b(?:hide|filter|collapse|show only|only show|this week|unfinished|active only)\b/i.test(brief) &&
    summary.after < summary.before &&
    contains(before.rows, after.rows)
  )
    return { kind: 'filter', ...summary };
  if (
    /\b(?:shorten|abbreviat\w*|capital\w*|uppercase|lowercase|date (?:wording|format)|format\w* (?:the )?(?:dates?|days?))\b/i.test(
      brief
    ) &&
    before.rows.length === after.rows.length &&
    before.rows.every((row, i) => {
      const next = after.rows[i];
      return row.controls === next.controls && row.canonical === next.canonical;
    })
  )
    return { kind: 'format', ...summary };
  if (
    /\b(?:sort|reorder|reverse)\b/i.test(brief) &&
    equal(before.rows.map(r => JSON.stringify(r)).sort(), after.rows.map(r => JSON.stringify(r)).sort())
  )
    return { kind: 'order', ...summary };
  return false;
}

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
    previous ? (options?.tasks ?? []) : undefined
  );
  if (!previous) return !!after && (!after.hasContent || visibleCount(after) > 0);
  return compare(before, after, options?.brief ?? '');
}

async function trial(release, snapshot, signal, salt, phase, tasks = undefined) {
  const written = new Set();
  let edit,
    saved = false;
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
  const name = 'check' + randomBytes(16).toString('hex');
  let browser,
    ready = false,
    failed = false;
  const stop = () => browser?.close().catch(() => {});
  const reject = () => {
    failed = true;
  };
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
    const context = await browser.newContext({ offline: true, serviceWorkers: 'block', acceptDownloads: false });
    await context.addInitScript(observeReads, { name, state: snapshot.state, collections: snapshot.collections, salt });
    context.on('weberror', reject);
    // Chromium can discard an unread response body on navigation. Only
    // tolerate this for a write the isolated API has already read back.
    const committed = new WeakSet();
    context.on('response', response => {
      if (response.status() === 200 && response.request().method() === 'PUT') committed.add(response.request());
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
            !(phase !== 'read' && request.method() === 'PUT' && path.startsWith('/api/') && !url.search)) ||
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
          const convert = request.method() === 'PUT';
          if (convert) {
            if (request.headers()['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json')
              throw blocked();
            if (written.has(path) || written.size >= 128) throw blocked();
            written.add(path);
          }
          const response = convert
            ? await snapshot.write(path, request.postDataBuffer(), phase, edit)
            : await snapshot.handle(new Request(origin + path + url.search, { signal: timeout }));
          if (response.status !== 200) throw blocked();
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
      reject();
      return dialog.dismiss().catch(() => {});
    });
    ready = true;
    page.setDefaultTimeout(4000);
    async function open(afterSave = false) {
      written.clear();
      await page.goto(origin + '/', { timeout: 10000 });
      const usable = () =>
        page.evaluate(({ key, afterSave }) => globalThis[key]?.(afterSave), { key: name, afterSave });
      const deadline = Date.now() + 4000;
      let opened = false;
      while (!failed && Date.now() < deadline) {
        const result = await usable();
        if (!opened && (!result || !result.rows.length)) {
          const show = page.getByRole('button', { name: /^(?:show|view|open|see)\b/i });
          if ((await show.count()) === 1 && (await show.isEnabled())) {
            opened = true;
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
    const attempted = await trySave(page, tasks, change => {
      edit = change;
      phase = 'save';
      written.clear();
    });
    if (attempted) {
      const end = Date.now() + 4000;
      while (!failed && !saved && Date.now() < end) await page.waitForTimeout(50);
      if (!saved || failed) return false;
      await page.waitForTimeout(500);
      phase = 'reopen';
      const reopened = await open(edit.after);
      if (!reopened || failed || !reopened.sawSave) return false;
      if (
        !edit.before &&
        !contains(
          reopened.rows,
          initial.rows.filter(r => r.item)
        )
      )
        return false;
    }
    return !failed && initial;
  } catch {
    if (!ready || timeout.aborted) throw blocked();
    return false;
  } finally {
    timeout.removeEventListener('abort', stop);
    if (browser) await browser.close().catch(() => {});
  }
}
