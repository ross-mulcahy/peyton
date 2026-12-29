// Probe the listener without credentials. A transport failure, bad authority,
// privacy failure or wrong release is not evidence against the web bundle.
import { request } from 'node:http';
import { goalHeaders } from './goal-deployment.mjs';
import { loginPage } from './goal-cloud.mjs';

function read(port, host, path, status, limit = 4096) {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        headers: { Host: host },
        ...(typeof port === 'number' ? { port } : { socketPath: port.path }),
        path,
        agent: false,
        signal: AbortSignal.timeout(4000)
      },
      res => {
        res.on('error', reject);
        if (res.statusCode !== status) {
          res.destroy();
          return reject(Error('Unexpected response'));
        }
        const chunks = [];
        let size = 0;
        res.on('data', chunk => {
          size += chunk.length;
          if (size > limit) res.destroy(Error('Oversized response'));
          else chunks.push(chunk);
        });
        res.on('end', () => resolve(Buffer.concat(chunks)));
      }
    );
    req.on('error', reject);
    req.end();
  });
}

async function live(site, port, release) {
  await site.status();
  const host = new URL(site.origin).host;
  const health = JSON.parse(String(await read(port, host, '/api/health', 200)));
  if (health.release !== release.hash) throw Error('Release mismatch');
  await read(port, host, '/api/records', 401);
  const expected = Buffer.from(release.files.get('/index.html')[1], 'base64');
  if (!(await read(port, host, '/', 200, expected.length)).equals(expected)) throw Error('Entry mismatch');
}

// Replay the exact immutable release in a disposable sandboxed browser.
// No requests go to the deployed site. No session, owner key, arbitrary
// destination, write or per-customer data is supplied to application code.
export async function inspectRelease(release) {
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({
    ...(process.platform === 'linux' ? { executablePath: '/usr/bin/chromium' } : { channel: 'chrome' }),
    chromiumSandbox: true,
    headless: true,
    timeout: 10000,
    args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--disable-background-networking']
  });
  try {
    const context = await browser.newContext({ acceptDownloads: false, serviceWorkers: 'block' });
    const origin = 'https://recovery.invalid';
    let failure = null;
    await context.routeWebSocket('**/*', ws => ws.close());
    await context.route('**/*', async route => {
      const r = route.request();
      const url = new URL(r.url());
      if (url.origin !== origin || r.method() !== 'GET') return route.abort('blockedbyclient');
      const path = url.pathname;
      if (path === '/_peyton')
        return route.fulfill({ headers: goalHeaders, contentType: 'text/html', body: loginPage });
      if (path.startsWith('/api/'))
        return path === '/api/health'
          ? route.fulfill({ json: { release: release.hash } })
          : route.fulfill({ status: 401, json: { error: 'Sign in required' } });
      const file = release.files.get(path.endsWith('/') ? path + 'index.html' : path);
      if (!file) {
        if (r.resourceType() === 'script') failure = 'missing_script';
        return route.fulfill({ status: 404, body: '' });
      }
      return route.fulfill({ headers: goalHeaders, contentType: file[0], body: Buffer.from(file[1], 'base64') });
    });
    const page = await context.newPage();
    page.on('pageerror', () => {
      failure ??= 'javascript';
    });
    await page.goto(origin + '/', { timeout: 8000 });
    await page.waitForTimeout(1000);
    const visible = await page
      .locator('body')
      .evaluate(
        body => Boolean(body.ownerDocument.body.innerText.trim() || body.querySelector('input,canvas,svg,img,video')),
        undefined,
        {
          timeout: 3000
        }
      );
    return failure ?? (visible ? null : 'empty_page');
  } finally {
    await browser.close();
  }
}

export async function recoverSite(site, port, { inspect = inspectRelease } = {}) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === 4311) throw Error('Invalid site port.');
  return recover(site, port, inspect);
}

export async function recoverPrivateSite(site, listener, inspect = inspectRelease) {
  if (!listener.server.listening || listener.server.address() !== listener.path) throw Error('Private site stopped.');
  return recover(site, listener, inspect);
}

async function recover(site, port, inspect) {
  const expected = site.pointer();
  const { active, previous } = expected;
  const prior = site.protection();
  let candidate = prior.candidate;
  const commit = (status, reason = null, failures = 0) => {
    const at = new Date().toISOString();
    const rollback = status === 'rolled_back';
    const confirmations =
      prior.confirmations === undefined || rollback
        ? undefined
        : status !== 'healthy'
          ? 0
          : prior.confirmations === 2 ||
              (prior.confirmations === 1 &&
                Date.now() >= Date.parse(prior.at) &&
                Date.now() - Date.parse(prior.at) <= 300000)
            ? 2
            : 1;
    const result = {
      at,
      status,
      reason,
      failures,
      active: rollback ? previous : active,
      previous: rollback ? active : previous,
      proved:
        status === 'healthy' && confirmations !== 1
          ? active
          : rollback
            ? previous
            : status === 'unavailable'
              ? (prior.proved ?? null)
              : null,
      candidate: rollback ? undefined : candidate,
      confirmations,
      quarantine: prior.quarantine,
      incident: rollback || (status === 'blocked' && !prior.manual) ? active : prior.incident,
      fallback: rollback ? null : (prior.fallback ?? null),
      manual: !!prior.manual,
      failed: rollback ? active : (prior.failed ?? null),
      failedAt: rollback ? at : (prior.failedAt ?? null),
      failureReason: rollback ? reason : (prior.failureReason ?? null)
    };
    return site.recordHealth(expected, prior, result) ? result : { status: 'changed', at };
  };
  if (!active) return commit('waiting');
  let status = 'healthy',
    reason = null,
    failures = 0;
  try {
    const release = site.release(active);
    await live(site, port, release);
    reason = await inspect(release);
    if (candidate?.state === 'pending') {
      const fault = await inspect(site.release(candidate.release), candidate);
      await live(site, port, release);
      candidate = { ...candidate, state: fault ? 'held' : 'passed', checkedAt: new Date().toISOString() };
    }
    if (reason) {
      const recent = Date.now() - Date.parse(prior.at);
      const repeated = prior.active === active && prior.reason === reason && recent >= 0 && recent <= 600000;
      failures = repeated ? Math.min(2, prior.failures + 1) : 1;
      status = 'suspect';
      if (failures === 2) {
        status = 'blocked';
        if (
          !prior.manual &&
          previous &&
          prior.fallback === previous &&
          previous !== prior.failed &&
          !(await inspect(site.release(previous)))
        ) {
          // Recheck the live host and backing store before committing a decision.
          await live(site, port, release);
          status = 'rolled_back';
        }
      }
    }
  } catch {
    return commit('unavailable', 'probe');
  }
  const result = commit(status, reason, failures);
  // A verified, monitored deployment advances one durable page per tick.
  // Never treat maintenance failure as a reason to roll back a healthy app.
  if (
    expected.tracking &&
    result.status === 'healthy' &&
    !prior.manual &&
    !prior.incident &&
    !candidate &&
    active === site.protection().proved
  ) {
    try {
      const progress = await site.backfill(64, active);
      if (progress.phase !== 'idle') return { ...result, backfill: progress };
    } catch {
      return { ...result, backfill: { phase: 'unavailable' } };
    }
  }
  return result;
}
