import { once } from 'node:events';
import { lstatSync } from 'node:fs';
import { mkdtemp, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { loginPage } from './goal-cloud.mjs';
import { goalHeaders } from './goal-deployment.mjs';
import { journeyScope } from './hosted-outcomes.mjs';
import { journeyScript, journeyDocument } from './hosted-journey.mjs';
import { siteObservations } from './observations.mjs';
import { oversizedSave, privateResolutions, verifiedWriter } from './private-save-resolution.mjs';

// A trusted TLS proxy preserves Host. Never construct the external origin
// from forwarded headers. Owner control requests stay inside the local CLI.
export async function serveSite(site, port = 4320) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw Error('Invalid site port.');
  return listen(site, { port, host: '127.0.0.1' });
}

// Local project releases need neither a public hostname nor an unauthenticated
// loopback port. A fresh owner-only directory protects the Unix socket.
export async function servePrivateSite(site) {
  const dir = await mkdtemp('/tmp/peyton-web-');
  const path = join(dir, 'http');
  // Node removes its socket on close. Never recursively clean up a
  // directory that another process might have populated or replaced.
  const cleanup = () =>
    rmdir(dir).catch(error => {
      if (!['ENOENT', 'ENOTEMPTY', 'ENOTDIR'].includes(error.code)) throw error;
    });
  let server;
  try {
    server = await listen(site, { path });
    const socket = lstatSync(path);
    const folder = lstatSync(dir);
    return {
      path,
      server,
      // Node still reports "listening" after the socket is removed. Never
      // pass a private browser session to a replacement at the old path.
      connected() {
        try {
          const current = lstatSync(path);
          const parent = lstatSync(dir);
          return (
            server.listening &&
            server.address() === path &&
            current.isSocket() &&
            current.dev === socket.dev &&
            current.ino === socket.ino &&
            current.uid === process.getuid() &&
            parent.isDirectory() &&
            parent.dev === folder.dev &&
            parent.ino === folder.ino &&
            parent.uid === process.getuid() &&
            !(parent.mode & 0o077)
          );
        } catch {
          return false;
        }
      },
      async close() {
        await new Promise(resolve => {
          server.close(resolve);
          server.closeAllConnections();
        });
        await cleanup();
      }
    };
  } catch (error) {
    server?.close();
    await cleanup();
    throw error;
  }
}

async function listen(site, options) {
  const status = await site.status();
  if (status.active) site.current();
  const authority = new URL(site.origin).host;
  const local = options.path ? privateResolutions() : null;
  const server = createServer(
    { maxHeaderSize: 8192, headersTimeout: 10000, requestTimeout: 15000 },
    async (req, res) => {
      const send = (code, body = null, headers = {}) => {
        res.writeHead(code, { ...goalHeaders, ...headers });
        res.end(req.method === 'HEAD' ? undefined : body);
      };
      const h = req.headers;
      if (
        h.host !== authority ||
        req.headersDistinct.host?.length !== 1 ||
        (h.origin !== undefined && (h.origin !== site.origin || req.headersDistinct.origin?.length !== 1)) ||
        h.upgrade !== undefined ||
        h['service-worker'] !== undefined ||
        h['sec-fetch-dest'] === 'serviceworker'
      )
        return send(403);
      if (!/^\/(?!\/)/.test(req.url) || /[\\#]/.test(req.url)) return send(400);
      try {
        const url = new URL(site.origin + req.url);
        const path = url.pathname;
        if (path.startsWith('/api/')) {
          if (!['GET', 'POST', 'PUT', 'DELETE'].includes(req.method)) return send(405);
          const item = /^\/api\/records\/[^/]+\/[^/]+$/.test(path);
          const write =
            (req.method === 'PUT' && path === '/api/state') || (['PUT', 'DELETE'].includes(req.method) && item);
          const chunks = [];
          let size = 0;
          for await (const chunk of req) {
            size += chunk.length;
            if (size > 24576) {
              if (local && write && h.origin === site.origin) await oversizedSave(site, site.observeSave, h.cookie);
              return send(413);
            }
            chunks.push(chunk);
          }
          if (size && req.method === 'GET') return send(400);
          // Generated clients also send X-Workspace for memory previews.
          // Strip it here. Only the private CLI may present an owner key.
          const headers = new Headers();
          for (const name of ['origin', 'cookie', 'content-type']) if (h[name]) headers.set(name, String(h[name]));
          if (path === '/api/journey.js') {
            if (req.method !== 'GET' || url.search) return send(405);
            return send(200, journeyScript, { 'Content-Type': 'text/javascript; charset=utf-8' });
          }
          if (path === '/api/journey') {
            if (req.method !== 'POST' || url.search) return send(405);
            if (h.origin !== site.origin || (h['sec-fetch-site'] && h['sec-fetch-site'] !== 'same-origin'))
              return send(403);
            if (h['content-type'] !== 'application/json' || !size || size > 128) return send(400);
            const release = site.current();
            const access = await release.handle(new Request(site.origin + '/api/access', { headers }));
            if (!access.ok) return send(access.status);
            return send(site.observeJourney(release.hash, Buffer.concat(chunks).toString()) ? 204 : 400);
          }
          if (path === '/api/observations') {
            if (req.method !== 'GET' || url.search) return send(405);
            const access = await site.current().handle(new Request(site.origin + '/api/access', { headers }));
            if (!access.ok) return send(access.status);
            return send(200, JSON.stringify(siteObservations(site)), { 'Content-Type': 'application/json' });
          }
          const release = site.current();
          const observe = write ? site.observeSave(release.hash, !!local) : undefined;
          const body = size ? Buffer.concat(chunks) : undefined;
          const response = await release.handle(new Request(url, { method: req.method, headers, body }));
          const bytes = Buffer.from(await response.arrayBuffer());
          if (local && write && response.status === 503) {
            if (observe && h.origin === site.origin && (await verifiedWriter(release, site.origin, h.cookie)))
              observe(503);
          } else if (local && !url.search && (write || (req.method === 'GET' && (item || path === '/api/state')))) {
            const resolvedAttempts = local(
              release.hash,
              h.cookie,
              path,
              req.method,
              response.status,
              response.status === 409 ? body : bytes
            );
            observe?.(response.status, { resolvedAttempts, stateBytes: path === '/api/state' ? size : undefined });
          } else observe?.(response.status);
          return send(response.status, bytes, Object.fromEntries(response.headers));
        }
        if (!['GET', 'HEAD'].includes(req.method) || h['transfer-encoding'] || Number(h['content-length'] ?? 0) !== 0)
          return send(405);
        if (path === '/_peyton') return send(200, loginPage, { 'Content-Type': 'text/html; charset=utf-8' });
        const release = site.current();
        const asset = release.files.get(path.endsWith('/') ? path + 'index.html' : path);
        if (!asset) return send(404);
        const bytes = Buffer.from(asset[1], 'base64');
        if (
          req.method === 'GET' &&
          h.cookie &&
          (path === '/' || path === '/index.html') &&
          asset[0].startsWith('text/html')
        ) {
          try {
            const scope = journeyScope(site.pointer(), release.hash);
            if (scope) {
              const access = await release.handle(
                new Request(site.origin + '/api/access', { headers: { cookie: h.cookie } })
              );
              if (access.ok) return send(200, journeyDocument(bytes, scope), { 'Content-Type': asset[0] });
            }
          } catch {
            // A measurement failure must not block opening the application.
          }
        }
        return send(200, bytes, { 'Content-Type': asset[0] });
      } catch {
        if (!res.headersSent) send(503);
        else res.destroy();
      }
    }
  );
  server.maxConnections = 64;
  server.listen(options);
  await once(server, 'listening');
  return server;
}
