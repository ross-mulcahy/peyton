import { once } from 'node:events';
import { createServer } from 'node:http';
import { loginPage } from './goal-cloud.mjs';
import { goalHeaders } from './goal-deployment.mjs';
import { siteObservations } from './observations.mjs';

// A trusted TLS proxy preserves Host. Never construct the external origin
// from forwarded headers. Owner control requests stay inside the local CLI.
export async function serveSite(site, port = 4320) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw Error('Invalid site port.');
  const status = await site.status();
  if (status.active) site.current();
  const authority = new URL(site.origin).host;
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
          const chunks = [];
          let size = 0;
          for await (const chunk of req) {
            size += chunk.length;
            if (size > 24576) return send(413);
            chunks.push(chunk);
          }
          if (size && req.method === 'GET') return send(400);
          // Generated clients also send X-Workspace for memory previews.
          // Strip it here. Only the private CLI may present an owner key.
          const headers = new Headers();
          for (const name of ['origin', 'cookie', 'content-type']) if (h[name]) headers.set(name, String(h[name]));
          if (path === '/api/observations') {
            if (req.method !== 'GET' || url.search) return send(405);
            const access = await site.current().handle(new Request(site.origin + '/api/access', { headers }));
            if (!access.ok) return send(access.status);
            return send(200, JSON.stringify(siteObservations(site)), { 'Content-Type': 'application/json' });
          }
          const release = site.current();
          const write =
            (req.method === 'PUT' && path === '/api/state') ||
            (['PUT', 'DELETE'].includes(req.method) && /^\/api\/records\/[^/]+\/[^/]+$/.test(path));
          const observe = write ? site.observeSave(release.hash) : undefined;
          const response = await release.handle(
            new Request(url, { method: req.method, headers, body: size ? Buffer.concat(chunks) : undefined })
          );
          observe?.(response.status);
          return send(response.status, Buffer.from(await response.arrayBuffer()), Object.fromEntries(response.headers));
        }
        if (!['GET', 'HEAD'].includes(req.method) || h['transfer-encoding'] || Number(h['content-length'] ?? 0) !== 0)
          return send(405);
        if (path === '/_peyton') return send(200, loginPage, { 'Content-Type': 'text/html; charset=utf-8' });
        const asset = site.current().files.get(path.endsWith('/') ? path + 'index.html' : path);
        if (!asset) return send(404);
        return send(200, Buffer.from(asset[1], 'base64'), { 'Content-Type': asset[0] });
      } catch {
        if (!res.headersSent) send(503);
        else res.destroy();
      }
    }
  );
  server.maxConnections = 64;
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return server;
}
