import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { join } from 'node:path';
import { diagnosticRoute } from '../diagnostics.mjs';
import { fail } from '../store.mjs';

// HTTP layer: host/origin checks, static files, CSRF, JSON bodies and download headers.
export function createHttpServer(app, api) {
  const { requestContext, diagnostics, root, csrf, store } = app;
  const server = http.createServer((req, res) => requestContext.run({requestId:randomUUID()},async () => {
    const started=Date.now(),requestId=requestContext.getStore().requestId;
    res.setHeader('X-Peyton-Request-Id',requestId);
    res.once('finish',()=>{if(res.statusCode>=400 || !['/api/state','/api/desktop/status','/api/diagnostics'].includes(String(req.url).split('?')[0]))diagnostics.log(res.statusCode>=400?'request.failed':'request.finished',{requestId,route:diagnosticRoute(req.url),method:req.method,statusCode:res.statusCode,durationMs:Date.now()-started})});
    const send = (status, data, type = 'application/json; charset=utf-8') => {
      res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'" });
      res.end(Buffer.isBuffer(data) ? data : type.startsWith('application/json') ? JSON.stringify(data) : data);
    };
    try {
      const host = req.headers.host ?? '';
      if (!/^(127\.0\.0\.1|localhost):\d+$/.test(host)) throw fail('Invalid host.', 403);
      if (req.headers.origin && ![`http://127.0.0.1:${server.address().port}`, `http://localhost:${server.address().port}`].includes(req.headers.origin)) throw fail('Cross-origin requests are not allowed.', 403);
      if (req.headers['sec-fetch-site'] === 'cross-site') throw fail('Cross-site requests are not allowed.', 403);
      const path = new URL(req.url, `http://${host}`).pathname;
      if (!path.startsWith('/api/')) {
        if (req.method !== 'GET') throw fail('Method not allowed.', 405);
        const files = { '/screenshots.js':['screenshots.js','text/javascript; charset=utf-8'], '/benchmarks.js':['benchmarks.js','text/javascript; charset=utf-8'], '/usage.js':['usage.js','text/javascript; charset=utf-8'], '/draft-review.js': ['draft-review.js', 'text/javascript; charset=utf-8'], '/ui-state.js': ['ui-state.js', 'text/javascript; charset=utf-8'], '/ticket-controls.js': ['ticket-controls.js', 'text/javascript; charset=utf-8'], '/capture-scope.js': ['capture-scope.js', 'text/javascript; charset=utf-8'], '/automation.js': ['automation.js', 'text/javascript; charset=utf-8'], '/progress.js': ['progress.js', 'text/javascript; charset=utf-8'], '/': ['index.html', 'text/html; charset=utf-8'], '/app.js': ['app.js', 'text/javascript; charset=utf-8'], '/trash.js': ['trash.js', 'text/javascript; charset=utf-8'], '/icloud.js': ['icloud.js', 'text/javascript; charset=utf-8'], '/settings.js': ['settings.js', 'text/javascript; charset=utf-8'], '/planning.js': ['planning.js', 'text/javascript; charset=utf-8'], '/workflows.js': ['workflows.js', 'text/javascript; charset=utf-8'], '/run-status.js': ['run-status.js', 'text/javascript; charset=utf-8'], '/style.css': ['style.css', 'text/css; charset=utf-8'] };
        if (!files[path]) throw fail('File not found.', 404);
        return send(200, await readFile(join(root, 'public', files[path][0])), files[path][1]);
      }
      let body = {};
      if (!['GET', 'HEAD'].includes(req.method)) {
        if (req.headers['x-peyton-token'] !== csrf) throw fail('Reload Peyton and try again.', 403);
        if (!req.headers['content-type']?.startsWith('application/json')) throw fail('JSON body required.', 415);
        const chunks = []; let size = 0;
        const limit = path === '/api/backups/preview' ? 128 * 1024 * 1024 : /^\/api\/tickets\/[a-f0-9-]+\/screenshots$/.test(path) ? 3*1024*1024 : 250000;
        for await (const chunk of req) { size += chunk.length; if (size > limit) throw fail('Request is too large.', 413); chunks.push(chunk); }
        try { body = JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch { throw fail('Invalid JSON.'); }
        if (!body || Array.isArray(body) || typeof body !== 'object') throw fail('JSON object required.');
      }
      if (path === '/api/icloud/template') res.setHeader('Content-Disposition', 'attachment; filename="peyton-idea-template.txt"');
      if (path === '/api/export') res.setHeader('Content-Disposition', 'attachment; filename="peyton-export.json"');
      if(path==='/api/diagnostics/download')res.setHeader('Content-Disposition','attachment; filename="peyton-diagnostics.jsonl"');
      const backupDownload = path.match(/^\/api\/backups\/([a-f0-9-]{36})\/download$/i);
      if (backupDownload) res.setHeader('Content-Disposition', `attachment; filename="peyton-${backupDownload[1]}.peyton-backup.json"`);
      const artifactDownload = path.match(/^\/api\/runs\/([^/]+)\/artifacts\/([^/]+)\/download$/);
      if (artifactDownload && req.method === 'GET') {
        const artifact = store.get('runs', artifactDownload[1]).artifacts?.find(item => item.id === artifactDownload[2]);
        if (artifact) res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(artifact.filename)}`);
      }
      const outputDownload = path.match(/^\/api\/runs\/([a-f0-9-]{36})\/output$/i);
      if (outputDownload) res.setHeader('Content-Disposition', `attachment; filename="peyton-${outputDownload[1]}.txt"`);
      const writing = !['GET', 'HEAD'].includes(req.method);
      if (writing) app.writesInFlight++;
      try { send(200, await api(req.method, path, body),path==='/api/diagnostics/download'?'application/x-ndjson; charset=utf-8':req.method==='GET'&&/^\/api\/tickets\/[^/]+\/screenshots\/[^/]+$/.test(path)?'image/png':'application/json; charset=utf-8'); } finally { if (writing) { app.writesInFlight--; app.kickDecisionReviews(); app.queue.kick(); } }
    } catch (error) { send(error.status ?? 500, { error: error.status ? error.message : 'Something went wrong. Check the local server terminal.' }); if (!error.status) console.error(error); }
  }));
  return server;
}
