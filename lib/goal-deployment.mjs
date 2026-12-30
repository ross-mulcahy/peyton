import { previewContract, recordManifest } from './hosted-fields.mjs';
import { cloudHandler } from './goal-cloud-api.mjs';
import http from 'node:http';
import { once } from 'node:events';
import { scanFolder } from './ticket-workspace.mjs';
import { goalSnapshot, webAssets } from './preview.mjs';
import { now } from './store.mjs';

const loopback = '127.0.0.1';
const prefix = 'goal-deployment:';
const delays = [1000, 5000, 15000, 30000, 60000];
const blocked = reason => ({ status: 'blocked', reason });
const unavailable = () => blocked('A current verified web delivery in this Space is required.');
export const goalHeaders = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-DNS-Prefetch-Control': 'off',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy':
    'camera=(), microphone=(), geolocation=(), display-capture=(), payment=(), usb=(), serial=(), clipboard-read=()',
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; media-src 'self'; connect-src 'self'; worker-src 'none'; frame-src 'none'; frame-ancestors 'none'; object-src 'none'; form-action 'none'; base-uri 'none'"
};

// Look up a literal path in memory. Never resolve a request against disk,
// forward a request, or fall through to Peyton's API.
function assetPath(target) {
  const raw = target.split('?', 1)[0];
  if (!raw.startsWith('/') || raw.includes('//') || /%2f|%5c/i.test(raw) || target.includes('#')) return;
  let path;
  try {
    path = decodeURIComponent(raw);
  } catch {
    return;
  }
  if (path.includes('\\') || /\p{Cc}/u.test(path) || path.split('/').some(part => part.startsWith('.'))) return;
  return path.endsWith('/') ? path + 'index.html' : path;
}

function host(files, available, api = false) {
  const handle = api ? cloudHandler(null, 'local', null, 1024, previewContract(files.get(recordManifest)?.body)) : null;
  const server = http.createServer(
    { maxHeaderSize: 8192, headersTimeout: 10000, requestTimeout: 15000 },
    async (req, res) => {
      const send = (code, type = 'text/plain', body = undefined) => {
        res.writeHead(code, { ...goalHeaders, 'Content-Type': type });
        res.end(req.method === 'HEAD' ? undefined : body);
      };
      const authority = loopback + ':' + req.socket.localPort;
      const h = req.headers;
      const navigation =
        h['sec-fetch-mode'] === 'navigate' && h['sec-fetch-dest'] === 'document' && h['sec-fetch-user'] === '?1';
      if (
        h.host !== authority ||
        req.headersDistinct.host?.length !== 1 ||
        (h.origin !== undefined && (h.origin !== 'http://' + authority || req.headersDistinct.origin?.length !== 1)) ||
        (h['sec-fetch-site'] && !['none', 'same-origin'].includes(h['sec-fetch-site']) && !navigation) ||
        h['service-worker'] !== undefined ||
        h['sec-fetch-dest'] === 'serviceworker' ||
        h.upgrade !== undefined
      )
        return send(403);
      // Local goals never expose the developer machine or query a cluster.
      if (handle && req.url === '/api/observations' && req.method === 'GET')
        return send(available() ? 200 : 503, 'application/json', '{"enabled":false}');
      if (
        handle &&
        (['/api/health', '/api/state', '/api/access'].includes(req.url) || /^\/api\/records(?:[/?]|$)/.test(req.url))
      ) {
        if (!available()) return send(503);
        try {
          const chunks = [];
          let length = 0;
          for await (const chunk of req) {
            length += chunk.length;
            if (length > 24576) return send(413);
            chunks.push(chunk);
          }
          if (!available()) return send(503);
          const response = await handle(
            new Request('http://' + authority + req.url, {
              method: req.method,
              headers: new Headers(Object.entries(h).map(([k, v]) => [k, String(v)])),
              body: length ? Buffer.concat(chunks) : undefined
            })
          );
          return send(response.status, 'application/json', Buffer.from(await response.arrayBuffer()));
        } catch {
          return send(400);
        }
      }
      if (!['GET', 'HEAD'].includes(req.method) || h['transfer-encoding'] || Number(h['content-length'] ?? 0) !== 0)
        return send(405);
      const file = files.get(assetPath(req.url));
      if (!file) return send(404);
      if (!available()) return send(503);
      send(200, file.contentType, file.body);
    }
  );
  server.maxConnections = 64;
  return server;
}

async function stopServer(server) {
  if (!server?.listening) return;
  await new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  });
}

export function privateCheckHost(files) {
  // Work journeys get a disposable origin, no open port and no live rows.
  const url = 'https://check.invalid';
  const handle = cloudHandler(null, 'local', null, 1024, previewContract(files.get(recordManifest)?.body));
  return {
    url,
    privateState: true,
    close: async () => {},
    async route(route, sharedWorkspace = undefined, readPage = undefined) {
      const req = route.request(),
        target = new URL(req.url());
      if (target.origin !== url) return route.abort();
      if (target.pathname === '/api/observations' && req.method() === 'GET')
        return route.fulfill({ headers: goalHeaders, json: { enabled: false } });
      if (target.pathname.startsWith('/api/')) {
        // Match private app sessions. Each editor has separate browser
        // storage, but both see the same synthetic server-side workspace.
        const headers = new Headers(req.headers());
        if (sharedWorkspace) headers.set('X-Workspace', sharedWorkspace);
        const response = await handle(
          new Request(target, {
            method: req.method(),
            headers,
            body: req.postDataBuffer() ?? undefined
          })
        );
        if (readPage && req.method() === 'GET' && response.ok && target.pathname.startsWith('/api/records/'))
          readPage(req, await response.clone().json());
        return route.fulfill({
          status: response.status,
          headers: goalHeaders,
          contentType: 'application/json',
          body: Buffer.from(await response.arrayBuffer())
        });
      }
      const file = files.get(assetPath(target.pathname));
      return file && req.method() === 'GET'
        ? route.fulfill({ ...file, headers: goalHeaders })
        : route.fulfill({ status: 404, body: '' });
    }
  };
}

// Exercise the exact serving policy on a disposable port before review.
export async function serveGoalCheck(root, api = false, privateWeb = false) {
  const capture = new Map();
  const inventory = await scanFolder(root, { goal: true, capture });
  const files = webAssets(inventory, capture, '');
  if (privateWeb) return privateCheckHost(files);
  const server = host(files, () => true, api);
  server.listen({ host: loopback, port: 0, exclusive: true });
  await once(server, 'listening');
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
  return { url: 'http://' + loopback + ':' + port, close: () => stopServer(server) };
}

// Persist only the identity and port reservation. "Online" always means that
// this host has bound that port and verified its own immutable copy.
export function createGoalDeployments(app) {
  const { store } = app;
  const sites = new Map();
  let closed = false;
  const live = site => !closed && !app.closing && sites.get(site.projectId) === site;
  const reservations = () => store.all('local_settings').filter(s => s.id.startsWith(prefix));
  const saved = id => {
    try {
      return store.get('local_settings', prefix + id);
    } catch (error) {
      if (error.status !== 404) throw error;
    }
  };
  function identity(projectId, workspace) {
    const project = store.get('projects', projectId);
    const mission = app.autopilot.status(projectId);
    if (
      project.workspace !== workspace ||
      !['personal', 'work'].includes(workspace) ||
      project.goalProject !== true ||
      project.goalWeb !== true ||
      mission?.status !== 'finished' ||
      !mission.runId ||
      !mission.delivery?.hash
    )
      return;
    return { id: prefix + projectId, projectId, workspace, runId: mission.runId, hash: mission.delivery.hash };
  }
  const matches = (a, b) =>
    a &&
    b &&
    a.id === b.id &&
    a.workspace === b.workspace &&
    a.projectId === b.projectId &&
    a.runId === b.runId &&
    a.hash === b.hash;
  function current(site) {
    if (!live(site)) return false;
    try {
      const record = saved(site.projectId);
      return (
        matches(site, record) &&
        !record.offline &&
        record.port === site.port &&
        (site.check ? site.check() : matches(site, identity(site.projectId, site.workspace)))
      );
    } catch {
      return false;
    }
  }
  function save(site, offline = false) {
    const { id, projectId, workspace, runId, hash, port } = site;
    store.put('local_settings', { id, projectId, workspace, runId, hash, port, offline, updatedAt: now() });
  }
  function invalidate(site) {
    clearTimeout(site.timer);
    if (sites.get(site.projectId) === site) sites.delete(site.projectId);
    return stopServer(site.server);
  }
  function hold(site, error) {
    if (!current(site)) return unavailable();
    const reason =
      error.code === 'EADDRINUSE'
        ? 'The saved local port is busy. The address is reserved to preserve browser data.'
        : error.code === 'ENOENT' || error.status === 409
          ? 'The verified web build is missing or changed. Only the original checked files can be served.'
          : 'Peyton could not start the local web server.';
    const delay = delays[site.retries++];
    if (delay) {
      site.timer = setTimeout(() => {
        if (current(site)) begin(site);
      }, delay);
      site.timer.unref();
    }
    site.result = blocked(reason + (delay ? ' Retrying automatically.' : ' Retry when available.'));
    try {
      save(site);
    } catch {
      /* The in-memory result remains blocked if storage is unavailable. */
    }
    return site.result;
  }
  async function bind(site) {
    let server;
    try {
      const { files, current: check } = await goalSnapshot(app, site.projectId, site);
      site.check = check;
      if (!current(site)) return unavailable();
      server = host(
        files,
        () => site.result.status === 'online' && current(site),
        store.get('projects', site.projectId).goalApi === true
      );
      server.listen({ host: loopback, port: site.port, exclusive: true });
      await once(server, 'listening');
      if (!current(site)) {
        await stopServer(server);
        return unavailable();
      }
      const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
      // The OS may assign a port previously reserved by an offline project.
      if (reservations().some(record => record.id !== site.id && record.port === port))
        throw Object.assign(new Error('Reserved local address.'), { code: 'EADDRINUSE' });
      site.port = port;
      save(site);
      site.server = server;
      site.retries = 0;
      site.result = { status: 'online', url: 'http://' + loopback + ':' + port + '/' };
      server.on('error', error => {
        if (!live(site)) return;
        void stopServer(server);
        hold(site, error);
      });
      return site.result;
    } catch (error) {
      await stopServer(server);
      return hold(site, error);
    }
  }
  function begin(site) {
    clearTimeout(site.timer);
    site.result = { status: 'starting' };
    site.pending = bind(site).finally(() => {
      site.pending = null;
    });
    return site.pending;
  }
  async function deploy(projectId, workspace) {
    if (closed || app.closing) return unavailable();
    try {
      const owner = identity(projectId, workspace);
      if (!owner) return unavailable();
      const record = saved(projectId);
      if (
        record &&
        (!matches(owner, record) ||
          !Number.isInteger(record.port) ||
          (record.port !== 0 && (record.port < 1024 || record.port > 65535)))
      )
        return unavailable();
      const prior = sites.get(projectId);
      if (prior) {
        if (!matches(owner, prior) || !current(prior)) return unavailable();
        if (prior.pending) return prior.pending;
        if (prior.server?.listening) return prior.result;
        prior.retries = 0;
        return begin(prior);
      }
      const site = { ...owner, port: record?.port ?? 0, retries: 0 };
      if (!record || record.offline) save(site);
      sites.set(projectId, site);
      return begin(site);
    } catch {
      return unavailable();
    }
  }
  async function stop(projectId, workspace) {
    if (closed || app.closing) return unavailable();
    const site = sites.get(projectId);
    if (!site || workspace !== site.workspace || !current(site)) return unavailable();
    save(site, true);
    await invalidate(site);
    await site.pending;
    return { status: 'offline' };
  }
  async function start() {
    // Older builds have no reservation. Opening Peyton never opts them in.
    for (const record of reservations()) {
      if (closed || app.closing) return;
      if (!record.offline && record.id === prefix + record.projectId && !saved(record.projectId)?.offline)
        await deploy(record.projectId, record.workspace);
    }
  }
  function status(projectId) {
    const site = sites.get(projectId);
    if (!site) return null;
    if (!current(site)) {
      void invalidate(site);
      return null;
    }
    return { ...site.result };
  }
  async function close() {
    closed = true;
    await Promise.all(
      [...sites.values()].map(async site => {
        await invalidate(site);
        await site.pending;
      })
    );
  }
  return { start, deploy, status, stop, close };
}
