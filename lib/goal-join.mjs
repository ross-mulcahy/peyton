import { chmod, mkdir, mkdtemp, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { verificationStamp, verifiedForDependents } from './autonomy.mjs';
import { validateGoalPaths } from './goal-files.mjs';
import { fail } from './store.mjs';
import {
  copyTrackedSnapshot,
  createWorkspace,
  discardWorkspace,
  goalWorkspaceLimits,
  scanFolder,
  treeFingerprint,
  workspacePaths
} from './ticket-workspace.mjs';

const stale = () =>
  Object.assign(fail('Missing or stale verified prerequisite for the build.', 409), { code: 'stale_evidence' });
const conflict = path => fail('Independent tickets conflict at ' + path + '. No changes were combined.', 409);
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const validId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]+$/.test(value);
const same = (a, b) => a?.sha256 === b?.sha256 && a?.mode === b?.mode && a?.size === b?.size;
const original = project => project.projectFolder ?? project.path;

function parents(ticket) {
  const ids = ticket.dependencies ?? [];
  if (
    !Array.isArray(ids) ||
    ids.length > 2 ||
    ids.some(id => !validId(id) || id === ticket.id) ||
    new Set(ids).size !== ids.length ||
    ticket.workCopy?.reviewBase
  )
    throw stale();
  return ids;
}

// Only the original verified sibling copies are eligible. Never follow a
// path supplied by another project, a restored ticket or a stale revision.
function prerequisite(store, project, ticket, id) {
  const other = store.get('tickets', id);
  const folder = original(project);
  if (
    !other ||
    other.id !== id ||
    other.projectId !== project.id ||
    other.goalRunId !== ticket.goalRunId ||
    other.deletedAt ||
    other.restoredAt ||
    other.workCopy?.status !== 'active' ||
    other.workCopy.folder !== folder ||
    other.workCopy.path !== workspacePaths('', project.id, id, folder).tree ||
    other.workCopy.basedOn !== (parents(other)[0] ?? null) ||
    !verifiedForDependents(other) ||
    !hash(other.verified.tree)
  )
    throw stale();
  if (store.where) {
    const stamp = verificationStamp(other, store.where('runs', 'ticketId', id));
    if (!stamp || ['tree', 'buildRunId', 'reviewRunId', 'checksRunId'].some(key => stamp[key] !== other.verified[key]))
      throw stale();
  }
  return other;
}

function assertLineage(store, ticket, expected) {
  if (!store.where) return;
  for (const run of store.where('runs', 'ticketId', ticket.id)) {
    if (run.type !== 'execute' || !run.allowEdits) continue;
    if (run.goalChange?.before !== expected || !hash(run.goalChange.after)) throw stale();
    expected = run.goalChange.after;
  }
  if (expected !== ticket.verified.tree) throw stale();
}

async function verifiedFiles(path, expected, capture = undefined) {
  const files = await scanFolder(path, { goal: true, capture });
  if (treeFingerprint(files) !== expected) throw stale();
  return new Map(Object.entries(files));
}

// scanFolder orders directory entries before descending. A flat lexical
// sort would incorrectly put "a.js" before "a/file.js".
function comparePaths(a, b) {
  const left = a.split('/'),
    right = b.split('/');
  for (let i = 0; i < Math.min(left.length, right.length); i++)
    if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
  return left.length - right.length;
}

// Reject case aliases, duplicate files and file/directory conflicts on
// every volume, including when a new sibling path shadows inherited work.
function register(entries, path) {
  let prefix = '';
  for (const part of path.split('/')) {
    prefix += part;
    const key = prefix.normalize('NFKC').toLowerCase();
    const existing = entries.get(key);
    if (existing && (existing !== prefix || prefix === path)) throw conflict(path);
    entries.set(key, prefix === path ? true : prefix);
    prefix += '/';
  }
}

function checkOwnership(inherited, paths) {
  const entries = new Map();
  for (const path of inherited.keys()) register(entries, path);
  for (const path of paths) register(entries, path);
}

function merge(base, left, right) {
  const merged = new Map(),
    entries = new Map();
  let bytes = 0;
  const paths = new Set([...base.keys(), ...left.keys(), ...right.keys()]);
  for (const path of [...paths].sort(comparePaths)) {
    const start = base.get(path),
      a = left.get(path),
      b = right.get(path);
    if (!same(a, b) && !same(a, start) && !same(b, start)) throw conflict(path);
    const chosen = same(a, start) ? b : a;
    if (!chosen) continue;
    register(entries, path);
    bytes += chosen.size;
    if (merged.size >= goalWorkspaceLimits.files || bytes > goalWorkspaceLimits.bytes)
      throw fail('Combined goal files exceed the build limits.', 409);
    merged.set(path, chosen);
  }
  return merged;
}

async function inputs(store, project, ticket, materialize = false) {
  const ids = parents(ticket),
    folder = original(project);
  if (
    !hash(project.initialTree) ||
    !validId(project.id) ||
    !validId(ticket.id) ||
    !ticket.goalRunId ||
    project.id !== ticket.projectId ||
    !project.goalProject
  )
    throw stale();
  if (
    ticket.workCopy &&
    (ticket.workCopy.basedOn !== (ids[0] ?? null) ||
      ticket.workCopy.path !== workspacePaths('', project.id, ticket.id, folder).tree ||
      ticket.workCopy.folder !== folder ||
      ticket.workCopy.status !== 'active')
  )
    throw stale();
  const [left, right] = ids.map(id => prerequisite(store, project, ticket, id));
  if (!right) return { tree: left?.verified.tree ?? project.initialTree, source: left?.workCopy.path ?? folder };
  const common = parents(left);
  if (common.length > 1 || common[0] === ticket.id || JSON.stringify(common) !== JSON.stringify(parents(right)))
    throw stale();
  const ancestor = common.length ? prerequisite(store, project, ticket, common[0]) : null;
  const expected = ancestor?.verified.tree ?? project.initialTree;
  assertLineage(store, left, expected);
  assertLineage(store, right, expected);
  const base = await verifiedFiles(ancestor?.workCopy.path ?? folder, expected);
  const a = await verifiedFiles(left.workCopy.path, left.verified.tree);
  const contents = materialize ? new Map() : undefined;
  const b = await verifiedFiles(right.workCopy.path, right.verified.tree, contents);
  const files = merge(base, a, b);
  const tree = treeFingerprint(Object.fromEntries(files));
  if (
    ticket.workCopy &&
    (JSON.stringify(ticket.workCopy.joined) !== JSON.stringify(ids) || ticket.workCopy.combinedFingerprint !== tree)
  )
    throw stale();
  return { tree, source: left.workCopy.path, join: { a, files, contents } };
}

/** Expected pre-edit tree, independently reproducible at verification, restart and delivery. */
export async function goalBaseTree(store, project, ticket) {
  return (await inputs(store, project, ticket)).tree;
}

// Clone the left tree into a private staging folder. Apply only the delta
// from the right, using the exact bytes that passed its fingerprint check.
// The subsequent createWorkspace verifies the complete combined tree.
async function stageJoin(source, stage, { a, files, contents }) {
  await copyTrackedSnapshot(source, stage, Object.fromEntries(a));
  const directories = new Set();
  for (const [path, before] of a) {
    if (same(files.get(path), before)) continue;
    const dest = join(stage, path);
    await unlink(dest);
    for (let dir = dirname(dest); dir !== stage; dir = dirname(dir)) directories.add(dir);
  }
  for (const dir of [...directories].sort((a, b) => b.length - a.length))
    await rmdir(dir).catch(error => {
      if (error.code !== 'ENOTEMPTY') throw error;
    });
  for (const [path, after] of files) {
    if (same(a.get(path), after)) continue;
    const dest = join(stage, path);
    await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
    await writeFile(dest, contents.get(path), { mode: 0o600, flag: 'wx' });
    await chmod(dest, after.mode);
  }
}

export async function prepareGoalWorkspace({ dataDir, store, project, ticket, limits }) {
  const { tree, source, join: combined } = await inputs(store, project, ticket, true);
  if (ticket.concurrent) {
    if (combined) throw stale();
    const paths = validateGoalPaths(ticket.concurrent.paths);
    checkOwnership(await verifiedFiles(source, tree), paths);
  }
  const options = { dataDir, projectId: project.id, ticketId: ticket.id, folder: project.path };
  const ids = parents(ticket);
  const stage = combined ? await mkdtemp(join(dirname(project.path), '.goal-join-')) : null;
  try {
    if (stage) await stageJoin(source, stage, combined);
    const created = await createWorkspace({
      ...options,
      source: stage ?? source,
      basedOn: ids[0] ?? null,
      goalTree: tree,
      limits
    });
    if (stage) {
      try {
        if ((await goalBaseTree(store, project, ticket)) !== tree) throw stale();
      } catch (error) {
        await discardWorkspace({ ...options, all: true });
        throw error;
      }
    }
    return {
      mode: 'ticket',
      status: 'active',
      folder: project.path,
      ...created,
      ...(stage ? { joined: [...ids], combinedFingerprint: tree } : {})
    };
  } finally {
    if (stage) await rm(stage, { recursive: true, force: true });
  }
}
