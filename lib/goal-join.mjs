import { chmod, mkdir, mkdtemp, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { verificationStamp, verifiedForDependents } from './autonomy.mjs';
import { validateGoalPaths } from './goal-files.mjs';
import { goalTicketLimit } from './goal-plan.mjs';
import { goalMerger, resolvedGoalFile } from './goal-merge.mjs';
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
    ids.length > (ticket.goalGraph === true ? goalTicketLimit - 1 : 2) ||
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
    (other.goalGraph === true) !== (ticket.goalGraph === true) ||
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

function orderedFiles(files) {
  const merged = new Map(),
    entries = new Map();
  let bytes = 0;
  for (const path of [...files.keys()].sort(comparePaths)) {
    const chosen = files.get(path);
    register(entries, path);
    bytes += chosen.size;
    if (merged.size >= goalWorkspaceLimits.files || bytes > goalWorkspaceLimits.bytes)
      throw fail('Combined goal files exceed the build limits.', 409);
    merged.set(path, chosen);
  }
  return merged;
}

function merge(base, left, right) {
  const files = new Map();
  for (const path of new Set([...base.keys(), ...left.keys(), ...right.keys()])) {
    const start = base.get(path),
      a = left.get(path),
      b = right.get(path);
    if (!same(a, b) && !same(a, start) && !same(b, start)) throw conflict(path);
    const chosen = same(a, start) ? b : a;
    if (chosen) files.set(path, chosen);
  }
  return orderedFiles(files);
}

// Visit each reachable ticket exactly once. The limit includes the target.
// Check cycles and stale receipts before reading any file contents.
function graphOrder(store, project, ticket) {
  const ordered = new Map(),
    pending = new Set([ticket.id]);
  function visit(id) {
    if (ordered.has(id)) return ordered.get(id);
    if (pending.has(id) || pending.size + ordered.size >= goalTicketLimit) throw stale();
    pending.add(id);
    const row = prerequisite(store, project, ticket, id);
    const ancestors = new Set();
    for (const parent of parents(row)) {
      const prior = visit(parent);
      ancestors.add(parent);
      for (const ancestor of prior.ancestors) ancestors.add(ancestor);
    }
    pending.delete(id);
    const node = { row, ancestors };
    ordered.set(id, node);
    return node;
  }
  for (const id of parents(ticket)) visit(id);
  return ordered;
}

// Only a unique latest common verified ancestor is a reliable merge base.
// Separate roots share the original project snapshot. Criss-cross joins
// with multiple incomparable merge bases cannot choose one arbitrarily.
function sharedBase({ initial, folder, ordered }, writers, path) {
  const shared = [...writers[0].ancestors].filter(id => writers.every(node => node.ancestors.has(id)));
  // An unrelated delete/recreate or exclusive ownership assignment
  // invalidates a textual comparison against the older common file.
  for (const writer of writers)
    for (const id of writer.ancestors) {
      if (shared.includes(id)) continue;
      const node = ordered.get(id);
      if (node.delta.has(path) && (!node.delta.get(path) || node.row.concurrent)) throw conflict(path);
    }
  if (!shared.length) return { folder, file: initial.get(path) };
  const newest = shared.filter(id => !shared.some(other => ordered.get(other).ancestors.has(id)));
  if (newest.length !== 1) throw conflict(path);
  const node = ordered.get(newest[0]);
  return { folder: node.row.workCopy.path, file: node.files.get(path) };
}

// Each verified node contributes only its own delta against its reconstructed
// input. A deletion is an explicit write of undefined. Walking backwards lets
// later edits supersede ancestors, including a deliberate revert to the
// original bytes. Keep *all* concurrent writers of identical bytes so a
// descendant of just one of them cannot silently replace the others.
async function graphBase(context, ancestors, row) {
  const { initial, ordered } = context;
  const ids = parents(row);
  const generated = new Map(),
    conflictPaths = [];
  if (!ids.length) return { files: initial, generated, conflictPaths };
  if (ids.length === 1) return { files: ordered.get(ids[0]).files, generated, conflictPaths };
  const files = new Map(initial),
    writers = new Map();
  for (const [id, node] of [...ordered].reverse()) {
    if (!ancestors.has(id)) continue;
    for (const [path, value] of node.delta) {
      const latest = writers.get(path);
      if (latest) {
        if (latest.some(other => other.ancestors.has(id))) continue;
        if (node.row.concurrent || latest.some(other => other.row.concurrent)) throw conflict(path);
        latest.push(node);
      } else {
        writers.set(path, [node]);
        if (value) files.set(path, value);
        else files.delete(path);
      }
    }
  }
  let markedBytes = 0;
  for (const [path, latest] of writers) {
    if (latest.every(node => same(files.get(path), node.files.get(path)))) continue;
    const base = sharedBase(context, latest, path);
    const versions = latest.map(node => ({
      id: node.row.id,
      folder: node.row.workCopy.path,
      file: node.files.get(path)
    }));
    const result = await context.merge(path, base, versions, !row.concurrent);
    if (!result) throw conflict(path);
    files.set(path, result.file);
    generated.set(path, result.bytes);
    if (result.marked) {
      markedBytes += result.bytes.length;
      if (conflictPaths.length >= 16 || markedBytes > 1024 * 1024) throw conflict(path);
      conflictPaths.push(path);
    }
  }
  return { files: orderedFiles(files), generated, conflictPaths: conflictPaths.sort(comparePaths) };
}

function graphReceipt(row, tree, conflictPaths) {
  const ids = parents(row),
    copy = row.workCopy;
  if (!copy) return;
  if (JSON.stringify(copy.conflictPaths ?? []) !== JSON.stringify(conflictPaths)) throw stale();
  if (ids.length >= 2) {
    if (JSON.stringify(copy.joined) !== JSON.stringify(ids) || copy.combinedFingerprint !== tree) throw stale();
  } else if (copy.joined !== undefined || copy.combinedFingerprint !== undefined) throw stale();
}

function deltaFor(row, before, after) {
  const delta = new Map();
  for (const [path, file] of after) if (!same(file, before.get(path))) delta.set(path, file);
  for (const path of before.keys()) if (!after.has(path)) delta.set(path, undefined);
  if (row.concurrent) {
    const paths = validateGoalPaths(row.concurrent.paths);
    checkOwnership(before, paths);
    if (row.goalFinal || delta.size !== paths.length || paths.some(path => !delta.get(path)?.size)) throw stale();
  }
  return delta;
}

// Retain only the changed bytes needed to supplement the first direct
// parent. A second verified scan of each donor bounds the memory cost to
// one donor plus the merged tree, regardless of fan-in.
async function graphContents(nodes, files, contents) {
  const donors = new Map();
  for (const [path, file] of files) {
    if (contents.has(path) || same(nodes[0].files.get(path), file)) continue;
    const donor = nodes.find(node => same(node.files.get(path), file));
    if (!donor) throw stale();
    if (!donors.has(donor)) donors.set(donor, []);
    donors.get(donor).push(path);
  }
  for (const [{ row }, paths] of donors) {
    const bytes = new Map();
    await verifiedFiles(row.workCopy.path, row.verified.tree, bytes);
    for (const path of paths) contents.set(path, bytes.get(path));
  }
  return contents;
}

async function graphInputs(store, project, ticket, materialize) {
  const ordered = graphOrder(store, project, ticket);
  const folder = original(project);
  const initial = await verifiedFiles(folder, project.initialTree);
  const context = { ordered, folder, initial, merge: goalMerger() };
  for (const node of ordered.values()) {
    const { row, ancestors } = node;
    const { files: base, conflictPaths } = await graphBase(context, ancestors, row);
    const expected = treeFingerprint(Object.fromEntries(base));
    graphReceipt(row, expected, conflictPaths);
    assertLineage(store, row, expected);
    node.files = await verifiedFiles(row.workCopy.path, row.verified.tree);
    for (const path of conflictPaths) {
      const actual = node.files.get(path);
      if (actual?.mode !== base.get(path).mode || !(await resolvedGoalFile(row.workCopy.path, path, actual)))
        throw stale();
    }
    node.delta = deltaFor(row, base, node.files);
  }
  const ids = parents(ticket),
    nodes = ids.map(id => ordered.get(id));
  const { files, generated, conflictPaths } = await graphBase(context, new Set(ordered.keys()), ticket);
  const tree = treeFingerprint(Object.fromEntries(files));
  graphReceipt(ticket, tree, conflictPaths);
  if (ticket.concurrent) checkOwnership(files, validateGoalPaths(ticket.concurrent.paths));
  const source = nodes[0]?.row.workCopy.path ?? folder;
  if (ids.length < 2) return { source, tree };
  const contents = materialize ? await graphContents(nodes, files, generated) : undefined;
  return { source, tree, join: { a: nodes[0].files, files, contents, conflictPaths } };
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
  if (ticket.goalGraph === true) return graphInputs(store, project, ticket, materialize);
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

/** Expected pre-edit tree, independently reproducible at verification,
 * restart and delivery. Supply an array to check the current resolution
 * against the same reconstructed input before executing a build.
 * @param {string[] | null} [unresolved]
 */
export async function goalBaseTree(store, project, ticket, unresolved = null) {
  const base = await inputs(store, project, ticket);
  if (unresolved && base.join?.conflictPaths?.length) {
    const path = ticket.workCopy?.path;
    const current = path ? await scanFolder(path, { goal: true }) : {};
    for (const name of base.join.conflictPaths) {
      if (
        !Object.hasOwn(current, name) ||
        current[name].mode !== base.join.files.get(name).mode ||
        !(await resolvedGoalFile(path, name, current[name]))
      )
        unresolved.push(name);
    }
  }
  return base.tree;
}

// Clone the first parent into a private staging folder. Apply the remaining
// changes using the exact bytes that passed their fingerprint checks.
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
  if (ticket.concurrent && ticket.goalGraph !== true) {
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
      ...(combined?.conflictPaths?.length ? { conflictPaths: combined.conflictPaths } : {}),
      ...(stage ? { joined: [...ids], combinedFingerprint: tree } : {})
    };
  } finally {
    if (stage) await rm(stage, { recursive: true, force: true });
  }
}
