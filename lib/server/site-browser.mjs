import { request } from 'node:http';
import { fail } from '../store.mjs';
import { goalHeaders } from '../goal-deployment.mjs';
import { oversizedSave } from '../private-save-resolution.mjs';

// The browser never receives an owner key or session cookie. Only this
// same-origin bridge can reach the project's private HTTP listener.
async function session(site) {
  const { code } = await site.admin('session', {});
  const response = await site.current().handle(
    new Request(site.origin + '/api/unlock', {
      method: 'POST',
      headers: { origin: site.origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code })
    })
  );
  const cookie = response.headers.get('set-cookie')?.split(';')[0];
  if (!response.ok || !cookie) throw Error('Login failed.');
  return cookie;
}

function forward(listener, url, method, cookie, body) {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath: listener.path,
        agent: false,
        path: url.pathname + url.search,
        method,
        signal: AbortSignal.timeout(10000),
        headers: {
          Host: url.host,
          Origin: url.origin,
          Cookie: cookie,
          ...(body ? { 'Content-Type': 'application/json', 'Content-Length': String(body.length) } : {})
        }
      },
      res => {
        const chunks = [];
        res.on('error', reject);
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            headers: goalHeaders,
            contentType: res.headers['content-type'] ?? 'text/plain',
            body: Buffer.concat(chunks)
          })
        );
      }
    );
    req.on('error', reject);
    req.end(body);
  });
}

export async function openPrivateBrowser(site, listener, current, launch, observeSave = undefined) {
  const { chromium } = await import('playwright-core');
  let browser;
  try {
    const cookie = await session(site);
    browser = await (launch ?? (opts => chromium.launch(opts)))({
      ...(process.platform === 'linux' ? { executablePath: '/usr/bin/chromium' } : { channel: 'chrome' }),
      headless: false,
      chromiumSandbox: true,
      timeout: 15000,
      args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--disable-background-networking']
    });
    const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false, offline: true });
    await context.routeWebSocket('**/*', ws => ws.close());
    await context.route('**/*', async route => {
      try {
        const r = route.request(),
          url = new URL(r.url()),
          method = r.method(),
          body = r.postDataBuffer();
        const path = url.pathname;
        const records = /^\/api\/records(?:\/[a-z0-9_-]+){0,2}$/.test(path);
        const data = records || path === '/api/state';
        if (
          !current() ||
          url.origin !== site.origin ||
          /%|\/\/|\\/.test(path) ||
          path === '/_peyton' ||
          (path.startsWith('/api/') && !data && !['/api/access', '/api/health', '/api/observations'].includes(path)) ||
          !(method === 'GET' || (data && method === 'PUT') || (records && method === 'DELETE'))
        )
          return route.abort();
        if ((body?.length ?? 0) > 24576) {
          if (!data || method === 'GET') return route.abort();
          if (path === '/api/state' || /^\/api\/records\/[a-z0-9_-]+\/[a-z0-9_-]+$/.test(path))
            await oversizedSave(site, observeSave, cookie);
          return current()
            ? route.fulfill({
                status: 413,
                headers: goalHeaders,
                contentType: 'application/json',
                body: JSON.stringify({ error: 'Save exceeds the size limit' })
              })
            : route.abort();
        }
        const response = await forward(listener, url, method, cookie, body);
        return current() ? route.fulfill(response) : route.abort();
      } catch {
        await route.abort().catch(() => {});
      }
    });
    const page = await context.newPage();
    if (!current() || !(await page.goto(site.origin + '/', { timeout: 15000 }))?.ok() || !current()) throw Error();
    page.once('close', () => browser.close().catch(() => {}));
    return browser;
  } catch {
    await browser?.close().catch(() => {});
    throw fail('Unable to open the private deployment. Check Chrome and project health.', 409);
  }
}
