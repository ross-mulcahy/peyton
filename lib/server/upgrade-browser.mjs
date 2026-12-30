import { randomBytes } from 'node:crypto';
import { goalHeaders } from '../goal-deployment.mjs';

const origin = 'https://upgrade.invalid';
const blocked = () => Error('Private compatibility check unavailable.');

// Runs inside the disposable context before the app. A successful fetch or
// a revision lookup says nothing about whether the candidate can use the
// saved fields. Observe access to existing properties without sending any
// values, DOM contents or application errors back as test evidence.
function observeReads({ name, state, collections }) {
  const { document, window } = globalThis;
  const remaining = new Set(collections);
  const savedText = new Set();
  if (state) remaining.add('/state');
  let unsafe = false,
    hasContent = false,
    before;
  const visible = node => {
    if (!node.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    const box = node.getBoundingClientRect();
    return (
      box.width > 0 &&
      box.height > 0 &&
      box.right > 0 &&
      box.bottom > 0 &&
      box.top < window.innerHeight &&
      box.left < window.innerWidth
    );
  };
  const screen = () => {
    const body = document.body;
    if (!body) return '';
    // innerText includes transparent descendants. Keep only the rendered
    // text and form values, so hidden output cannot establish recovery.
    const walker = document.createTreeWalker(body, window.NodeFilter.SHOW_TEXT);
    const lines = [];
    while (walker.nextNode()) {
      const current = walker.currentNode;
      if (current.textContent.trim() && visible(current.parentElement)) lines.push(current.textContent);
    }
    const values = Array.from(body.querySelectorAll('input,textarea,select'))
      .filter(visible)
      .map(field => ('value' in field ? field.value : ''));
    return [...lines, ...values].join('\n').trim();
  };
  window.addEventListener('securitypolicyviolation', () => {
    unsafe = true;
  });
  // Offline browser routing covers HTTP. Disable independent transports
  // as well, including WebRTC's non-HTTP connection setup.
  for (const key of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'WebTransport'])
    Object.defineProperty(window, key, { value: undefined });

  const watch = (row, group) => {
    if (!remaining.has(group) || row?.archived || !row?.data || typeof row.data !== 'object') return;
    const fields = Object.keys(row.data);
    const target = fields.length ? row.data : row;
    for (const key of fields.length ? fields : ['data']) {
      const value = target[key];
      const assign = next =>
        Object.defineProperty(target, key, { value: next, configurable: true, enumerable: true, writable: true });
      Object.defineProperty(target, key, {
        enumerable: true,
        configurable: true,
        get() {
          if (remaining.delete(group)) before ??= screen();
          // These values never leave the page. A stored note can itself
          // contain a failure message, and an empty collection is valid.
          if (typeof value === 'string') savedText.add(value.trim());
          hasContent ||=
            value && typeof value === 'object'
              ? Object.keys(value).length > 0
              : typeof value === 'string'
                ? !!value.trim()
                : !!value;
          if (Object.getOwnPropertyDescriptor(target, key)?.configurable) assign(value);
          return value;
        },
        set: assign
      });
    }
  };
  const consume = (data, path) => {
    if (path === '/api/state') watch(data, '/state');
    else if (path?.startsWith('/api/records/')) {
      const group = path.split('/')[3];
      if (Array.isArray(data?.items)) {
        for (const row of data.items) watch(row, group);
      } else watch(data, group);
    }
    return data;
  };
  const json = Response.prototype.json;
  Response.prototype.json = async function () {
    const data = await json.call(this);
    if (this.ok && this.url) consume(data, new URL(this.url).pathname);
    return data;
  };
  const text = Response.prototype.text;
  const waiting = new Map();
  Response.prototype.text = async function () {
    const body = await text.call(this);
    if (this.ok && this.url) waiting.set(body, new URL(this.url).pathname);
    return body;
  };
  const parse = JSON.parse;
  JSON.parse = function (input, reviver) {
    const data = parse(input, reviver);
    const path = waiting.get(input);
    waiting.delete(input);
    return consume(data, path);
  };
  Object.defineProperty(window, name, {
    value: () => {
      if (unsafe || remaining.size) return false;
      const current = screen();
      if (!current || current === before) return false;
      // A heading often stays visible above a failed restoration.
      // Test each visible message without projecting text into diagnostics.
      for (const text of current.split('\n')) {
        const line = text.trim();
        if (savedText.has(line)) continue;
        if (
          /^(?:loading(?:[ .…]*$|\b.*(?:failed|error))|error(?:$|[:.!]| (?:loading|reading|opening|restoring)\b)|(?:cannot|unable to|could not|failed to) (?:load|open|read|restore)\b)/i.test(
            line
          ) ||
          (hasContent && /^no saved data(?: found| available)?[.!]?$/i.test(line))
        )
          return false;
      }
      return !Array.from(document.querySelectorAll('[role="alert"],[aria-invalid="true"]')).some(
        node => visible(node) && (node.matches('[aria-invalid="true"]') || node.textContent.trim())
      );
    }
  });
}

// A read-only replay on an unresolvable origin. The caller owns a private
// snapshot and supplies its own authentication. Never forward browser
// headers or write requests, capture traces, or expose diagnostic strings.
export async function inspectUpgrade(release, snapshot, signal = new AbortController().signal) {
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
    await context.addInitScript(observeReads, { name, state: snapshot.state, collections: snapshot.collections });
    context.on('weberror', reject);
    context.on('requestfailed', reject);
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
          request.method() !== 'GET' ||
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
          const response = await snapshot.handle(new Request(origin + path + url.search, { signal: timeout }));
          if (response.status !== 200) throw blocked();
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
    await page.goto(origin + '/', { timeout: 10000 });
    const usable = () => page.evaluate(key => globalThis[key]?.() === true, name);
    const deadline = Date.now() + 4000;
    while (!failed && Date.now() < deadline) {
      if (await usable()) {
        await page.waitForTimeout(500);
        return (await usable()) && !failed && !timeout.aborted;
      }
      await page.waitForTimeout(100);
    }
    return false;
  } catch {
    if (!ready || timeout.aborted) throw blocked();
    return false;
  } finally {
    timeout.removeEventListener('abort', stop);
    if (browser) await browser.close().catch(() => {});
  }
}
