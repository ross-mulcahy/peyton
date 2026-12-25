import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { resolve, relative, extname } from 'node:path';
import { priorBuild } from './goal-delivery.mjs';
import { confined } from './verification.mjs';
import { reviewEvidence } from './review-evidence.mjs';
import { ticketView } from './ticket-folder.mjs';
import { choice, fail } from './store.mjs';

const origin = 'https://preview.invalid';
const types = {
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2'
};

// Freeze only declared files from the exact passing check. Chrome never gets filesystem access or a server URL.
export async function previewFiles(project, run) {
  const root = await realpath(project.path);
  const profile = project.testProfile;
  const webRoot = profile.browser.webRoot === '.' ? root : await confined(root, profile.browser.webRoot);
  const files = new Map();
  let total = 0;
  for (const path of new Set([...profile.sources, ...profile.targets])) {
    const local = relative(webRoot, resolve(root, path));
    const contentType = types[extname(local)];
    if (!contentType || local.startsWith('..')) continue;
    const saved = [...run.report.source.files, ...run.report.targets.files].find(f => f.path === path);
    const body = await readFile(await confined(root, path));
    total += body.length;
    if (total > 32 * 1024 * 1024 || createHash('sha256').update(body).digest('hex') !== saved?.sha256)
      throw fail('Preview assets changed or exceed 32 MB. Run fresh checks.', 409);
    files.set('/' + local, { body, contentType });
  }
  if (!files.has('/index.html'))
    throw fail('Include the web root’s index.html and assets in the test profile sources or targets.', 409);
  return files;
}

// A goal is previewed from its released copy, never a worker's directory.
// The delivery hash covers every tracked file. Only web/ reaches Chromium.
export async function goalSnapshot(app, id, body) {
  const workspace = choice(body.workspace, ['personal', 'work'], 'Space');
  const mission = app.autopilot.status(id);
  const receipt = mission?.delivery;
  const signature = JSON.stringify([mission?.runId, receipt]);
  const current = () => {
    const project = app.store.get('projects', id);
    const latest = app.autopilot.status(id);
    return (
      project.goalProject === true &&
      project.goalWeb === true &&
      project.workspace === workspace &&
      !project.deletedAt &&
      latest?.status === 'finished' &&
      signature === JSON.stringify([latest.runId, latest.delivery])
    );
  };
  if (
    !current() ||
    !receipt?.hash ||
    receipt.receipts?.at(-1)?.tree !== receipt.hash ||
    receipt.tests?.status !== 'observed' ||
    !Number.isSafeInteger(receipt.tests.count) ||
    receipt.tests.count < 1 ||
    !Array.isArray(receipt.viewports) ||
    !['desktop', 'mobile'].every(name => receipt.viewports.includes(name))
  )
    throw fail('Choose a delivered web build in this Space with passing desktop and mobile checks.', 409);
  const bytes = new Map();
  const { files: verified } = await priorBuild(app, id, workspace, bytes);
  return { files: webAssets(verified, bytes), current };
}

export function webAssets(verified, bytes, prefix = 'web/') {
  const files = new Map();
  let total = 0;
  for (const [name, data] of Object.entries(verified)) {
    if (!name.startsWith(prefix)) continue;
    const contentType = types[extname(name)];
    if (!contentType) continue;
    const body = bytes.get(name);
    total += body.length;
    if (total > 32 * 1024 * 1024 || createHash('sha256').update(body).digest('hex') !== data.sha256)
      throw fail('Preview assets changed or exceed 32 MB.', 409);
    files.set('/' + name.slice(prefix.length), { body, contentType });
  }
  if (!files.get('/index.html')?.body.length) throw fail('The delivered web entry point is missing.', 409);
  return files;
}

async function ticketSnapshot(app, id, body) {
  const ticket = app.store.get('tickets', id);
  const project = ticketView(app.store.get('projects', ticket.projectId), ticket);
  const runs = app.store.where('runs', 'ticketId', id);
  const evidence = await reviewEvidence(project, ticket, runs);
  const run = runs.find(r => r.id === evidence.runId);
  if (
    ticket.status !== 'review' ||
    ticket.updatedAt !== body.expectedUpdatedAt ||
    evidence.status !== 'current' ||
    body.runId !== run?.id ||
    run?.provider !== 'local' ||
    !project.testProfile?.enabled ||
    !project.testProfile.browser?.webRoot ||
    !run.report.checks.some(c => c.kind === 'browser-ui' && c.passed) ||
    (project.testProfile.ticketIds?.length && !project.testProfile.ticketIds.includes(id)) ||
    (await app.projectPath(project.path)) !== project.path
  )
    throw fail('Refresh review. A current passing static browser check is required.', 409);
  const files = await previewFiles(project, run);
  return { files, current: () => app.store.get('tickets', id).updatedAt === ticket.updatedAt };
}

export function createPreview(app, launch = null) {
  let current,
    opening = false;
  async function show(snapshot, id, body) {
    if (opening || app.hasActive() || app.maintenance || app.closing)
      throw fail('Wait for idle before opening an isolated preview.', 409);
    opening = true;
    let browser;
    try {
      const { files, current: stillCurrent } = await snapshot(app, id, body);
      const guard = () => {
        if (app.closing || app.maintenance || app.hasActive() || !stillCurrent())
          throw fail('The work or its verification changed during preview.', 409);
      };
      guard();
      const { chromium } = await import('playwright-core');
      await current?.close();
      browser = launch ? await launch() : await chromium.launch({ channel: 'chrome', headless: false, timeout: 15000 });
      const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false, offline: true });
      await context.routeWebSocket('**/*', ws => ws.close());
      await context.route('**/*', route => {
        const req = route.request(),
          url = new URL(req.url());
        if (url.protocol !== 'https:' || url.origin !== origin || req.method() !== 'GET') return route.abort();
        let path;
        try {
          path = decodeURIComponent(url.pathname);
        } catch {
          return route.abort();
        }
        const file = files.get(path.endsWith('/') ? path + 'index.html' : path);
        return file
          ? route.fulfill({
              ...file,
              headers: {
                'Content-Security-Policy':
                  "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-src 'none'; form-action 'none'; object-src 'none'; base-uri 'none'"
              }
            })
          : route.fulfill({ status: 404, body: 'Asset outside checked preview' });
      });
      const page = await context.newPage();
      guard();
      await page.goto(origin, { timeout: 10000 });
      guard();
      current = browser;
      const timer = setTimeout(() => browser.close().catch(() => {}), 600000);
      timer.unref();
      browser.on('disconnected', () => {
        clearTimeout(timer);
        if (current === browser) current = null;
      });
      page.on('close', () => browser.close().catch(() => {}));
      return { opened: true };
    } catch (error) {
      await browser?.close().catch(() => {});
      if (error.status) throw error;
      throw fail('Unable to open the checked site in Chrome. Check browser setup and review the saved screens.', 409);
    } finally {
      opening = false;
    }
  }
  return {
    open: (id, body) => show(ticketSnapshot, id, body),
    openGoal: (id, body) => show(goalSnapshot, id, body),
    close: async () => current?.close()
  };
}
