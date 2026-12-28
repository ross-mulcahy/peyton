import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  writeFileSync
} from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { createStore, fail } from '../store.mjs';
import { goalTestProfile, heldCommand, testProfile } from '../verification.mjs';

export const workMarker = '.work-instance';
const identity = 'isolated-work-v1';
const denied = () => fail('This action is unavailable in the isolated Work instance.', 403);
const invalid = () => Error('Use an initialized, private Work instance owned by this account.');

function checkPrivate(path, directory = false) {
  const stat = lstatSync(path);
  if (
    realpathSync(path) !== path ||
    stat.uid !== process.getuid() ||
    stat.mode & 0o077 ||
    !(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1)
  )
    throw invalid();
}

// Initialization is explicit and one-time. Never turn a missing database or mount
// into an empty replacement, and never import a regular workspace into this one.
export function initializeWorkRoot(root) {
  checkPrivate(root, true);
  if (readdirSync(root).length) throw Error('Work initialization requires an empty directory.');
  const data = join(root, 'data'),
    instance = randomUUID();
  mkdirSync(data, { mode: 0o700 });
  mkdirSync(join(root, 'projects'), { mode: 0o700 });
  const store = createStore(data);
  try {
    store.atomic(() => {
      store.put('local_settings', { id: identity, instance });
      store.put('workspace_policies', { id: 'personal', providers: [] });
      store.put('workspace_policies', { id: 'work', providers: ['anthropic'] });
    });
  } finally {
    store.close();
  }
  chmodSync(join(data, 'peyton.sqlite'), 0o600);
  writeFileSync(join(data, workMarker), instance, { mode: 0o600, flag: 'wx' });
}

export function workData(root) {
  const dataDir = join(root, 'data'),
    marker = join(dataDir, workMarker);
  checkPrivate(root, true);
  checkPrivate(join(root, 'projects'), true);
  checkPrivate(dataDir, true);
  checkPrivate(marker);
  const database = join(dataDir, 'peyton.sqlite');
  checkPrivate(database);
  for (const name of readdirSync(dataDir))
    if (['connections.private.json', 'peyton.sqlite-wal', 'peyton.sqlite-shm'].includes(name))
      checkPrivate(join(dataDir, name));
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    const row = db.prepare('SELECT data FROM local_settings WHERE id = ?').get(identity);
    const instance = readFileSync(marker, 'utf8');
    if (!row || !instance || JSON.parse(String(row.data)).instance !== instance) throw invalid();
    for (const table of ['projects', 'tickets', 'captures', 'notifications'])
      if (db.prepare('SELECT 1 FROM ' + table + " WHERE json_extract(data, '$.workspace') IS NOT 'work' LIMIT 1").get())
        throw invalid();
  } finally {
    db.close();
  }
  return dataDir;
}

function allowedFolder(projectRoot, path) {
  if (!path) return;
  try {
    if (typeof path === 'string' && isAbsolute(path) && realpathSync(path) === path) {
      const part = relative(projectRoot, path);
      if (part && part !== '..' && !part.startsWith('..' + sep) && !isAbsolute(part) && lstatSync(path).isDirectory())
        return;
    }
  } catch {
    // Deliberately do not distinguish missing paths from forbidden ones.
  }
  throw fail('Use an existing project folder inside ' + projectRoot + '.', 403);
}

// Resolve human-friendly profile names to host-selected binaries and arguments.
// Validate again at execution and give tests the same read-only environment as
// the coding worker, including when a check is dispatched directly by the owner.
const suites = ['node', 'python'].map(runtime => goalTestProfile(runtime).commands[0].argv);
function boundedProfile(value) {
  if (!value) return null;
  if (
    !value.commands?.length ||
    value.commands.length > suites.length ||
    value.native ||
    value.browser ||
    value.regression ||
    value.targets?.length ||
    value.acceptanceChecks?.length
  )
    throw denied();
  const profile = testProfile(value);
  const seen = new Set();
  for (const command of profile.commands) {
    const argv = command.argv;
    const runtime = isDeepStrictEqual(argv, ['node', '--test'])
      ? 0
      : isDeepStrictEqual(argv, ['python3', '-m', 'unittest'])
        ? 1
        : suites.findIndex(suite => isDeepStrictEqual(argv, suite));
    if (runtime < 0 || seen.has(runtime) || command.kind !== 'test' || command.timeoutSeconds > 180) throw denied();
    seen.add(runtime);
    command.argv = suites[runtime];
  }
  return profile;
}

const getRoutes = [
  /^\/api\/runs\/[a-f0-9-]+\/activity$/,
  /^\/api\/(?:state|build|events|models|work\/status)$/,
  /^\/api\/(?:usage|learning)\/work(?:\/[a-f0-9-]+)?$/,
  /^\/api\/projects\/[a-f0-9-]+\/(?:knowledge|chat|autopilot)$/,
  /^\/api\/tickets\/[a-f0-9-]+\/(?:recommendations|review-evidence|project-knowledge)$/
];
const postRoutes = [
  /^\/api\/private-apps$/,
  /^\/api\/(?:projects|tickets|runs|runs\/quote|queue|queue\/settings|review\/settings|billing\/rates|notifications\/read)$/,
  /^\/api\/connections\/anthropic(?:\/(?:models|check))?$/,
  /^\/api\/adoption(?:\/inspect)?$/,
  /^\/api\/captures(?:\/[a-f0-9-]+\/convert)?$/,
  /^\/api\/queue\/[a-f0-9-]+\/(?:pause|resume|cancel|approve|estimate)$/,
  /^\/api\/projects\/[a-f0-9-]+\/(?:allowance|objectives|private-site|chat|chat\/clear|autopilot)$/,
  /^\/api\/tickets\/[a-f0-9-]+\/(?:budget|review|work-copy|notes|answers|guidance|planning|revise|context-review)$/,
  /^\/api\/tickets\/[a-f0-9-]+\/(?:phases\/[a-f0-9-]+\/complete|questions\/[a-f0-9-]+|guidance\/[a-f0-9-]+\/(?:apply|dismiss)|decision-reviews\/[a-f0-9-]+\/(?:resolve|retry))$/,
  /^\/api\/runs\/[a-f0-9-]+\/(?:cancel|draft-recommendations|import)$/
];

// Positive route list: a newly installed integration must be separately reviewed
// before it becomes reachable from the isolated server.
function routeAllowed(method, path) {
  if (method === 'GET') return getRoutes.some(route => route.test(path));
  if (method === 'POST') return postRoutes.some(route => route.test(path));
  return method === 'PATCH' && /^\/api\/(?:tickets|projects)\/[a-f0-9-]+$/.test(path);
}

export function activateWorkProfile(root, store) {
  const projectRoot = join(root, 'projects');
  const profile = { workspace: 'work', providers: ['anthropic'], projectRoot };
  const checkFolder = path => allowedFolder(projectRoot, path);
  for (const project of store.all('projects')) {
    checkFolder(project.path);
    boundedProfile(project.testProfile);
  }
  function commandImpl(argv, options) {
    checkFolder(options.root);
    if (!suites.some(suite => isDeepStrictEqual(argv, suite))) throw denied();
    return heldCommand(argv, { ...options, goal: true, readOnly: true });
  }
  store.atomic(() => {
    store.put('workspace_policies', { id: 'personal', providers: [] });
    store.put('workspace_policies', { id: 'work', providers: profile.providers });
  });

  // Issue credentials only after the single-writer lock. Browser Basic auth
  // is port-scoped, unlike cookies shared by unrelated loopback services.
  const token = randomBytes(32).toString('base64url');
  const file = join(root, 'access-token'),
    temporary = file + '.' + randomUUID();
  writeFileSync(temporary, token + '\n', { mode: 0o600, flag: 'wx' });
  renameSync(temporary, file);
  const bearer = Buffer.from('Bearer ' + token);
  const basic = Buffer.from('Basic ' + Buffer.from('work:' + token).toString('base64'));
  function authenticate(req, port) {
    const origin = 'http://127.0.0.1:' + port;
    const site = req.headers['sec-fetch-site'];
    if (
      req.socket.remoteAddress !== '127.0.0.1' ||
      req.headers.host !== '127.0.0.1:' + port ||
      (req.headers.origin && req.headers.origin !== origin) ||
      (site && site !== 'none' && site !== 'same-origin') ||
      !req.url.startsWith('/') ||
      req.url.startsWith('//')
    )
      throw denied();
    const header = Buffer.from(req.headers.authorization ?? '');
    return [bearer, basic].some(expected => expected.length === header.length && timingSafeEqual(expected, header));
  }
  function checkRoute(method, path) {
    if (!routeAllowed(method, path)) throw denied();
  }
  function restrict(path, body) {
    if (body.workspace !== undefined && body.workspace !== 'work') throw denied();
    if (body.provider != null && !['', 'anthropic', 'auto'].includes(body.provider)) throw denied();
    if (body.appConnector || body.localRepair || body.reviewBuild || body.heldDraft || body.recoveryKey) throw denied();
    if (path === '/api/review/settings') body.workspace = 'work';
    if (/^\/api\/projects(?:\/[a-f0-9-]+)?$/.test(path) || path.startsWith('/api/adoption')) {
      checkFolder(body.path);
      if (body.integration || body.documentation?.length) throw denied();
      if (body.testProfile !== undefined) body.testProfile = boundedProfile(body.testProfile);
    }
    const copy = path.match(/^\/api\/tickets\/([a-f0-9-]+)\/(?:review|work-copy)$/);
    if (copy) {
      const ticket = store.get('tickets', copy[1]);
      checkFolder(store.get('projects', ticket.projectId).path);
      checkFolder(ticket.workCopy?.folder);
      checkFolder(ticket.workCopy?.path);
    }
    const decision = path.match(/^\/api\/tickets\/([a-f0-9-]+)\/decision-reviews\/([a-f0-9-]+)\/resolve$/);
    if (decision && body.resolution === 'approve') {
      const review = store.get('tickets', decision[1]).decisionReviews?.find(item => item.id === decision[2]);
      if (body.ownerFile || review?.proposal?.action === 'authorize') throw denied();
    }
  }
  function snapshot(state) {
    const result = { ...state, workProfile: profile, backups: [], icloud: { available: false } };
    result.connections = {
      anthropic: state.connections.anthropic,
      codex: { available: false },
      context7: { available: false, configured: false, spaces: { work: { enabled: false } } }
    };
    for (const key of [
      'providerPolicies',
      'goalAvailable',
      'benchmarks',
      'aiUsage',
      'learning',
      'reviewSettingsByWorkspace'
    ])
      if (state[key]) result[key] = { work: state[key].work };
    result.reviewSettings = result.reviewSettingsByWorkspace?.work ?? state.reviewSettings;
    return result;
  }
  return { authenticate, checkRoute, restrict, checkFolder, snapshot, commandImpl };
}
