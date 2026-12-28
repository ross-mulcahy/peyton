import { MAX_BACKUP_BYTES } from '../backups.mjs';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { readdirSync } from 'node:fs';
import { join, extname } from 'node:path';
import { diagnosticRoute } from '../diagnostics.mjs';
import { fail } from '../store.mjs';
import { inlineImageTypes } from './routes/files.mjs';

// HTTP layer: host/origin checks, static files, CSRF, JSON bodies and download headers.
export function createHttpServer(app, api) {
  const { requestContext, diagnostics, root, csrf, store } = app;
  // Every .js and .css file in public/ is served at its own name, plus index.html at /.
  const types = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
  const staticFiles = {
    '/': ['index.html', 'text/html; charset=utf-8'],
    ...Object.fromEntries(
      readdirSync(join(root, 'public'))
        .filter(name => types[extname(name)])
        .map(name => [`/${name}`, [name, types[extname(name)]]])
    )
  };
  const port = () => /** @type {import('node:net').AddressInfo} */ (server.address()).port;
  const server = http.createServer((req, res) =>
    requestContext.run({ requestId: randomUUID() }, async () => {
      const started = Date.now(),
        requestId = requestContext.getStore().requestId;
      res.setHeader('X-Peyton-Request-Id', requestId);
      res.once('finish', () => {
        if (
          res.statusCode >= 400 ||
          !['/api/state', '/api/events', '/api/desktop/status', '/api/diagnostics'].includes(
            String(req.url).split('?')[0]
          )
        )
          diagnostics.log(res.statusCode >= 400 ? 'request.failed' : 'request.finished', {
            requestId,
            route: diagnosticRoute(req.url),
            method: req.method,
            statusCode: res.statusCode,
            durationMs: Date.now() - started
          });
      });
      const headers = {
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy':
          "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
      };
      const send = (status, data, type = 'application/json; charset=utf-8') => {
        res.writeHead(status, { 'Content-Type': type, ...headers });
        res.end(Buffer.isBuffer(data) ? data : type.startsWith('application/json') ? JSON.stringify(data) : data);
      };
      try {
        const host = req.headers.host ?? '';
        if (!/^(127\.0\.0\.1|localhost):\d+$/.test(host)) throw fail('Invalid host.', 403);
        if (
          req.headers.origin &&
          ![`http://127.0.0.1:${port()}`, `http://localhost:${port()}`].includes(req.headers.origin)
        )
          throw fail('Cross-origin requests are not allowed.', 403);
        if (req.headers['sec-fetch-site'] === 'cross-site') throw fail('Cross-site requests are not allowed.', 403);
        if (app.workProfile && !app.workProfile.authenticate(req, port())) {
          res.setHeader('WWW-Authenticate', 'Basic realm="Peyton Work"');
          return send(401, { error: 'Work instance sign-in required.' });
        }
        const path = new URL(req.url, `http://${host}`).pathname;
        if (path === '/api/events') {
          if (req.method !== 'GET') throw fail('Method not allowed.', 405);
          return app.changes.subscribe(req, res, headers);
        }
        if (!path.startsWith('/api/')) {
          if (req.method !== 'GET') throw fail('Method not allowed.', 405);
          const files = staticFiles;
          if (!files[path]) throw fail('File not found.', 404);
          return send(200, await readFile(join(root, 'public', files[path][0])), files[path][1]);
        }
        // Check the route before accepting large uploads or reading any record.
        app.workProfile?.checkRoute(req.method, path);
        let body = {};
        if (!['GET', 'HEAD'].includes(req.method)) {
          if (req.headers['x-peyton-token'] !== csrf) throw fail('Reload Peyton and try again.', 403);
          if (!req.headers['content-type']?.startsWith('application/json')) throw fail('JSON body required.', 415);
          const chunks = [];
          let size = 0;
          const limit =
            path === '/api/backups/preview'
              ? MAX_BACKUP_BYTES + 1024
              : /^\/api\/tickets\/[a-f0-9-]+\/screenshots$/.test(path)
                ? 3 * 1024 * 1024
                : 250000;
          for await (const chunk of req) {
            size += chunk.length;
            if (size > limit) throw fail('Request is too large.', 413);
            chunks.push(chunk);
          }
          try {
            body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
          } catch {
            throw fail('Invalid JSON.');
          }
          if (!body || Array.isArray(body) || typeof body !== 'object') throw fail('JSON object required.');
          app.workProfile?.restrict(path, body);
        }
        if (path === '/api/icloud/template')
          res.setHeader('Content-Disposition', 'attachment; filename="peyton-idea-template.txt"');
        if (path === '/api/export') res.setHeader('Content-Disposition', 'attachment; filename="peyton-export.json"');
        if (path === '/api/diagnostics/download')
          res.setHeader('Content-Disposition', 'attachment; filename="peyton-diagnostics.jsonl"');
        const backupDownload = path.match(/^\/api\/backups\/([a-f0-9-]{36})\/download$/i);
        if (backupDownload)
          res.setHeader('Content-Disposition', `attachment; filename="peyton-${backupDownload[1]}.peyton-backup.json"`);
        const artifactDownload = path.match(/^\/api\/runs\/([^/]+)\/artifacts\/([^/]+)\/download$/);
        if (artifactDownload && req.method === 'GET') {
          const artifact = store
            .get('runs', artifactDownload[1])
            .artifacts?.find(item => item.id === artifactDownload[2]);
          if (artifact)
            res.setHeader(
              'Content-Disposition',
              `attachment; filename*=UTF-8''${encodeURIComponent(artifact.filename)}`
            );
        }
        const artifactImage = path.match(/^\/api\/runs\/([^/]+)\/artifacts\/([^/]+)\/image$/);
        const imageType =
          artifactImage && req.method === 'GET'
            ? store.get('runs', artifactImage[1]).artifacts?.find(item => item.id === artifactImage[2])?.mime
            : null;
        if (
          req.method === 'GET' &&
          /^\/api\/(?:tickets\/[a-f0-9-]+\/recordings\/[a-f0-9-]{36}|projects\/[a-f0-9-]+\/review-builds\/[a-f0-9-]{36}\/capture\.mp4)$/.test(
            path
          )
        ) {
          const bytes = await api(req.method, path, body);
          const range = req.headers.range;
          const part = range && /^bytes=(\d+)-(\d*)$/.exec(range);
          const start = part ? Number(part[1]) : 0,
            end = part?.[2] ? Math.min(bytes.length - 1, Number(part[2])) : bytes.length - 1;
          res.setHeader('Accept-Ranges', 'bytes');
          if (range && (!part || start > end)) {
            res.setHeader('Content-Range', 'bytes */' + bytes.length);
            return send(416, Buffer.alloc(0), 'video/mp4');
          }
          if (part) res.setHeader('Content-Range', 'bytes ' + start + '-' + end + '/' + bytes.length);
          res.setHeader('Content-Length', end - start + 1);
          return send(part ? 206 : 200, bytes.subarray(start, end + 1), 'video/mp4');
        }
        const outputDownload = path.match(/^\/api\/runs\/([a-f0-9-]{36})\/output$/i);
        if (outputDownload)
          res.setHeader('Content-Disposition', `attachment; filename="peyton-${outputDownload[1]}.txt"`);
        const writing = !['GET', 'HEAD'].includes(req.method);
        if (writing) app.writesInFlight++;
        try {
          const output = await api(req.method, path, body);
          send(
            200,
            app.workProfile && path === '/api/state' ? app.workProfile.snapshot(output) : output,
            (path.startsWith('/api/combined/') ||
              /^\/api\/projects\/[a-f0-9-]+\/quality\/(native|reference|preview|previous)\.png$/.test(path) ||
              /^\/api\/projects\/[a-f0-9-]+\/review-builds\/[a-f0-9-]{36}\/[\w-]+\.png$/.test(path)) &&
              req.method === 'GET'
              ? 'image/png'
              : path === '/api/diagnostics/download'
                ? 'application/x-ndjson; charset=utf-8'
                : req.method === 'GET' && /^\/api\/tickets\/[^/]+\/screenshots\/[^/]+$/.test(path)
                  ? 'image/png'
                  : imageType && inlineImageTypes.includes(imageType)
                    ? imageType
                    : 'application/json; charset=utf-8'
          );
        } finally {
          if (writing) {
            app.writesInFlight--;
            app.changes.changed();
            app.kickDecisionReviews();
            app.queue.kick();
          }
        }
      } catch (error) {
        send(error.status ?? 500, {
          error: error.status ? error.message : 'Something went wrong. Check the local server terminal.'
        });
        if (!error.status) console.error(error);
      }
    })
  );
  return server;
}
