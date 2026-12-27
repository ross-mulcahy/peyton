// Offline transfer between trusted coordinators. The caller supplies the
// manifest digest independently. No archive paths, SQL or grants are accepted.
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { join, resolve } from 'node:path';
import { mkdir, mkdtemp, lstat, readFile, realpath, rm, writeFile, unlink, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { acquireServerLock } from './server/lock.mjs';
import { scanFolder, treeFingerprint, copyTrackedSnapshot } from './ticket-workspace.mjs';
import { goalSnapshot } from './preview.mjs';
import { folderGrant } from './folder-access.mjs';
import { goalTestProfile, runVerification } from './verification.mjs';
import { observedChecks } from './review-proof.mjs';
import { scanSource } from './source-repository.mjs';
import { backlogFor } from './goal-backlog.mjs';
import { portableRoadmap, portableFeature } from './goal-features.mjs';

const fingerprint = bytes => createHash('sha256').update(bytes).digest('hex');
const validId = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const requireTrue = (ok, message = 'Invalid ownership record.') => {
  if (!ok) throw Error(message);
};
const text = (value, n) => {
  requireTrue(typeof value === 'string' && value.trim() && value.length <= n);
  return value;
};
const quality = new Set(['overflow', 'reload', 'browser', 'tests', 'review', 'architecture']);
const timestamp = s => {
  requireTrue(typeof s === 'string' && Number.isFinite(Date.parse(s)) && new Date(s).toISOString() === s);
  return s;
};
const bindingKey = 'ownership:coordinator';
const settings = 'local_settings';

async function owned(path, folder = true) {
  const s = await lstat(path);
  requireTrue(
    s.uid === process.getuid() &&
      (folder ? s.isDirectory() : s.isFile() && s.nlink === 1) &&
      (await realpath(path)) === path,
    'Expected an owned, unlinked local path.'
  );
  return s;
}

// Copy only the policy and the evidence needed for the next turn. Site
// authority, incident reports, sessions, provider settings and logs stay local.
function policy(s, projectId, runId) {
  requireTrue(
    !s.awaitingLive && !s.assessment && s.roadmapStatus !== 'planning',
    'Wait for the current follow-up and its outcome before moving.'
  );
  const backlog = backlogFor(s, projectId);
  requireTrue(backlog.length <= 14 && backlog.filter(b => b.kind === 'brief').length <= 5);
  const features = backlog.filter(b => b.kind === 'feature');
  requireTrue(
    new Set(backlog.map(b => b.id)).size === backlog.length &&
      (!features.length ||
        (s.roadmap === true &&
          s.roadmapAt &&
          features.length <= 3 &&
          features.every((b, i) => !i || b.priority > features[i - 1].priority)))
  );
  const retired = s.retired ?? [];
  requireTrue(Array.isArray(retired) && retired.every(k => quality.has(k)));
  return {
    enabled: s.enabled === true,
    ...portableRoadmap(s),
    retired,
    backlog: backlog.map(item => {
      if (item.kind === 'feature') return portableFeature(item);
      const id = text(item.id, 80);
      if (item.kind === 'brief')
        return {
          id,
          kind: 'brief',
          goal: text(item.goal, 1000),
          ...(item.queuedAt ? { queuedAt: timestamp(item.queuedAt) } : {})
        };
      requireTrue(item.kind === 'quality' && quality.has(item.key));
      return { id, kind: 'quality', key: item.key, title: text(item.title, 200), reason: text(item.reason, 400) };
    }),
    ...(s.startedAt ? { startedAt: timestamp(s.startedAt) } : {}),
    ...(s.incidentAt ? { incidentAt: timestamp(s.incidentAt) } : {}),
    ...(s.attempt === runId ? { attempt: runId } : {}),
    ...(s.incidentAttempt === runId ? { incidentAttempt: runId } : {})
  };
}

function context(value) {
  const goal = text(value.goal, 8000);
  requireTrue(Array.isArray(value.tickets) && value.tickets.length <= 64);
  const tickets = value.tickets.map(t => ({ title: text(t.title, 200), acceptance: text(t.acceptance, 20000) }));
  return { goal, tickets };
}

function workspace(db, goalRoot) {
  const all = table =>
    db
      .prepare('SELECT data FROM ' + table + ' ORDER BY rowid')
      .all()
      .map(row => JSON.parse(String(row.data)));
  const get = (table, id) =>
    JSON.parse(String(db.prepare('SELECT data FROM ' + table + ' WHERE id=?').get(id)?.data ?? 'null'));
  const put = (table, row) =>
    db
      .prepare('INSERT INTO ' + table + '(id,data) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data')
      .run(row.id, JSON.stringify(row));
  const atomic = fn => {
    db.exec('BEGIN IMMEDIATE');
    try {
      fn();
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  };
  const status = id => get(settings, 'autopilot:' + id);
  return { goalRoot, store: { get, put, all, atomic }, autopilot: { status } };
}

function lineage(app, id) {
  const { store } = app,
    projects = store.all('projects');
  const chain = [];
  let next = id;
  while (next) {
    const p = store.get('projects', next),
      m = app.autopilot.status(next);
    requireTrue(
      validId(next) &&
        p?.id === next &&
        p.workspace === 'personal' &&
        p.goalSelfHosted === true &&
        p.goalWeb === true &&
        p.goalApi === true &&
        p.goalProject === true &&
        p.goalPersistent === true &&
        !p.goalCloud &&
        !p.deletedAt &&
        !p.restoredAt &&
        p.goalRuntime === 'node' &&
        m?.projectId === next &&
        m.status === 'finished' &&
        validId(m.runId) &&
        m.delivery?.hash &&
        !chain.some(row => row.id === next),
      'Choose a finished Personal self-hosted web project.'
    );
    const children = projects.filter(
      child =>
        child.previousProjectId === next &&
        !child.deletedAt &&
        !child.restoredAt &&
        !child.goalError &&
        app.autopilot.status(child.id)?.status !== 'stopped'
    );
    requireTrue(
      chain.length
        ? children.length === 1 && children[0].id === chain[0].id && m.delivery.hash === chain[0].initialTree
        : children.length === 0,
      'Choose the unique latest verified version without pending branches.'
    );
    chain.unshift(p);
    next = p.previousProjectId;
  }
  return chain;
}

async function scan(dir) {
  const temp = await mkdtemp(join(await realpath(tmpdir()), 'peyton-handoff-'));
  try {
    await scanSource(temp, dir);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

async function send(app, id, target, dir) {
  const { store } = app;
  const chain = lineage(app, id);
  const root = chain[0],
    p = chain.at(-1),
    mission = app.autopilot.status(id);
  const key = 'goal-care:' + root.id;
  const s = store.get(settings, key) ?? { id: key };
  const moving = target !== null;
  requireTrue(
    !s.handedOff || (moving && s.handedOff === target && s.movedProject === id),
    'Ownership was already transferred.'
  );
  const proof = await goalSnapshot(app, id, { workspace: 'personal' });
  const { hash, path, tests } = mission.delivery;
  const rows = store.all('tickets');
  const tickets = chain.flatMap(project => rows.filter(t => t.projectId === project.id && t.verified));
  const original = root.ownershipContext ?? { goal: root.brief, tickets: [] };
  const scope = context({ goal: original.goal, tickets: [...original.tickets, ...tickets].slice(-64) });
  // The size after the last extraction belongs to the source. Keep a
  // starter from immediately refactoring an already verified boundary.
  const baseline = mission.delivery.architecture
    ? { at: mission.delivery.at, statements: mission.delivery.architecture.after }
    : s.architectureBaseline;
  const transfer = {
    ...(baseline ? { architectureBaseline: baseline } : {}),
    format: 1,
    projectId: id,
    runId: mission.runId,
    hash,
    tests: tests.count,
    name: p.name,
    brief: p.brief,
    scope,
    target,
    createdAt: p.createdAt,
    ...(moving ? { policy: policy(s, id, mission.runId) } : {})
  };
  text(p.name, 100);
  text(p.brief, 8000);
  timestamp(p.createdAt);
  requireTrue(!dir.startsWith(path + '/') && !dir.startsWith(p.path + '/'), 'Export outside the project folders.');
  const body = JSON.stringify(transfer);
  requireTrue(Buffer.byteLength(body) <= 2 * 1024 * 1024);
  const digest = fingerprint(body);
  if (s.handedOff) requireTrue(s.movedDigest === digest, 'The original transfer has changed.');
  await mkdir(dir, { mode: 0o700 });
  let committed = false;
  try {
    await owned(dir);
    const build = join(dir, 'Build');
    await mkdir(build, { mode: 0o700 });
    await copyTrackedSnapshot(path, build, hash);
    await writeFile(join(dir, 'ownership.json'), body, { flag: 'wx', mode: 0o600 });
    await scan(dir);
    requireTrue(
      proof.current() && treeFingerprint(await scanFolder(build, { goal: true, exact: true })) === hash,
      'Build changed during transfer.'
    );
    if (moving && !s.handedOff)
      store.atomic(() => {
        for (const project of chain) store.put('projects', { ...project, goalHandedOff: true });
        store.put(settings, { ...s, handedOff: target, movedProject: id, movedDigest: digest });
      });
    committed = true;
    return { projectId: id, sha256: digest, target };
  } finally {
    if (!committed) await rm(dir, { recursive: true, force: true });
  }
}

async function receive(app, dir, digest, mode) {
  const { store, goalRoot } = app;
  await owned(dir);
  requireTrue((await readdir(dir)).sort().join('/') === 'Build/ownership.json');
  const file = join(dir, 'ownership.json');
  requireTrue((await owned(file, false)).size <= 2 * 1024 * 1024);
  const body = await readFile(file);
  requireTrue(fingerprint(body) === digest, 'Ownership digest mismatch.');
  const record = JSON.parse(body.toString('utf8'));
  const { projectId: id, runId, hash, tests, target } = record;
  const starter = mode !== 'receive';
  requireTrue(
    record.format === 1 &&
      validId(id) &&
      validId(runId) &&
      /^[a-f0-9]{64}$/.test(hash) &&
      Number.isSafeInteger(tests) &&
      tests > 0
  );
  requireTrue(
    starter ? target === null && !record.policy : validId(target) && target === store.get(settings, bindingKey)?.value,
    'Wrong coordinator or transfer type.'
  );
  const baseline = record.architectureBaseline;
  if (baseline !== undefined) requireTrue(Number.isSafeInteger(baseline?.statements) && baseline.statements > 0);
  const imported = 'ownership:received:' + id;
  requireTrue(
    !store.get('projects', id) &&
      !store.get(settings, imported) &&
      !store.get(settings, 'goal-care:' + id) &&
      !app.autopilot.status(id),
    'Project already present or received.'
  );
  const care = starter
    ? {
        enabled: mode !== 'adopt',
        roadmap: mode === 'adopt-roadmap' || mode === 'adopt-continuous',
        continuous: mode === 'adopt-continuous'
      }
    : policy(record.policy, id, runId);
  const source = join(dir, 'Build');
  await owned(source);
  requireTrue(
    treeFingerprint(await scanFolder(source, { goal: true, exact: true })) === hash,
    'Transferred build fingerprint mismatch.'
  );
  await scan(dir);
  await mkdir(goalRoot, { recursive: true, mode: 0o700 });
  await owned(goalRoot);
  const folder = join(goalRoot, id);
  const path = join(folder, 'Source'),
    build = join(folder, 'Build');
  const now = new Date().toISOString();
  const brief = text(record.brief, 8000);
  const project = {
    id,
    name: text(record.name, 100),
    workspace: 'personal',
    path,
    brief,
    createdAt: timestamp(record.createdAt),
    updatedAt: now,
    context: {
      goals: brief,
      constraints:
        'Personal self-hosted application. Keep all existing tests, data formats and access controls. No external actions.',
      references: ''
    },
    ownershipContext: context(record.scope),
    goalImported: true,
    goalProject: true,
    goalApi: true,
    goalSelfHosted: true,
    goalPersistent: true,
    goalWeb: true,
    goalRuntime: 'node',
    inheritedTests: tests,
    initialTree: hash,
    localWorkers: true,
    autonomy: 'L3',
    isolation: 'ticket',
    folderAccess: folderGrant(null, path, 'read-write'),
    decisions: [],
    documentation: [],
    runTimeLimitMinutes: null,
    testProfile: goalTestProfile('node')
  };
  await mkdir(folder, { mode: 0o700 });
  let committed = false;
  try {
    await mkdir(path, { mode: 0o700 });
    await mkdir(build, { mode: 0o700 });
    await copyTrackedSnapshot(source, build, hash);
    await copyTrackedSnapshot(build, path, hash);
    // Run only the built-in goal profile on a disposable copy. No imported
    // command, approval, role, deployment setting or workspace path is reused.
    const temp = await mkdtemp(join(folder, '.verify-'));
    let report;
    try {
      const stage = join(temp, 'app');
      await mkdir(stage, { mode: 0o700 });
      await copyTrackedSnapshot(build, stage, hash);
      ({ report } = await runVerification({
        project: { ...project, path: stage },
        minimumGoalTests: tests,
        signal: AbortSignal.timeout(180000),
        outputDirectory: join(temp, 'output'),
        workspace: app.dataDir,
        onEvent: () => {}
      }));
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
    const check = report.checks.find(c => c.kind === 'browser-ui');
    const results = report.checks[0]?.tests;
    requireTrue(
      observedChecks(report) &&
        report.tree === hash &&
        results?.status === 'observed' &&
        results.count >= tests &&
        ['desktop', 'mobile'].every(name => check?.viewports?.some(v => v.name === name && v.passed)),
      'Destination checks failed. No project activated.'
    );
    const files = await scanFolder(build, { goal: true, exact: true });
    requireTrue(
      treeFingerprint(files) === hash && treeFingerprint(await scanFolder(path, { goal: true, exact: true })) === hash,
      'Project files changed during transfer.'
    );
    const delivery = {
      path: build,
      hash,
      tests: results,
      at: now,
      files: Object.keys(files).length,
      viewports: ['desktop', 'mobile'],
      receipts: [{ tree: hash, imported: true }]
    };
    const mission = {
      id: 'autopilot:' + id,
      projectId: id,
      runId,
      status: 'finished',
      ticketIds: [],
      checks: [],
      startedAt: now,
      updatedAt: now,
      finishedAt: now,
      delivery
    };
    store.atomic(() => {
      store.put('projects', project);
      store.put(settings, mission);
      store.put(settings, {
        ...care,
        id: 'goal-care:' + id,
        generation: 1,
        ...(baseline ? { architectureBaseline: { at: timestamp(baseline.at), statements: baseline.statements } } : {})
      });
      store.put(settings, { id: imported, at: now, digest });
    });
    committed = true;
    return {
      projectId: id,
      hash,
      tests: results.count,
      viewports: delivery.viewports,
      maintenance: care.enabled,
      roadmap: care.roadmap
    };
  } finally {
    if (!committed) await rm(folder, { recursive: true, force: true });
  }
}

// Offline only. Do not initialize a missing workspace, run startup migrations
// or interrupt running work in order to transfer a delivery.
export async function transferGoal({ dataDir, goalRoot }, action, args) {
  dataDir = resolve(dataDir);
  goalRoot = resolve(goalRoot);
  const database = join(dataDir, 'peyton.sqlite');
  await owned(dataDir);
  await owned(database, false);
  const lock = acquireServerLock(dataDir);
  let db;
  try {
    db = new DatabaseSync(database, { timeout: 1000 });
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL;');
    const app = { ...workspace(db, goalRoot), dataDir };
    const { store } = app;
    requireTrue(
      !db.prepare("SELECT 1 FROM runs WHERE json_extract(data,'$.status')='running' LIMIT 1").get() &&
        !store.all('queue').some(j => ['running', 'queued'].includes(j.status)) &&
        !store.all(settings).some(s => s.id.startsWith('autopilot:') && s.status === 'running'),
      'A clean idle coordinator is required.'
    );
    if (action === 'target' && !args.length) {
      const value = store.get(settings, bindingKey)?.value ?? randomUUID();
      requireTrue(validId(value));
      store.put(settings, { id: bindingKey, value });
      return { target: value };
    }
    if (action === 'send' && args.length === 3 && validId(args[0]) && validId(args[1])) {
      requireTrue(args[1] !== store.get(settings, bindingKey)?.value, 'Choose another coordinator.');
      return await send(app, args[0], args[1], resolve(args[2]));
    }
    if (action === 'starter' && args.length === 2 && validId(args[0]))
      return await send(app, args[0], null, resolve(args[1]));
    if (['receive', 'adopt', 'adopt-care', 'adopt-roadmap', 'adopt-continuous'].includes(action) && args.length === 2)
      return await receive(app, resolve(args[0]), args[1], action);
    throw Error(
      'Use target, send PROJECT TARGET NEW_DIR, starter PROJECT NEW_DIR, or receive/adopt/adopt-care/adopt-roadmap/adopt-continuous DIR SHA256.'
    );
  } finally {
    db?.close();
    await unlink(lock);
  }
}
