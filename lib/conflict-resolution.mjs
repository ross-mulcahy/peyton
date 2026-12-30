import { renumber, verifyReferences } from './dependency-repair.mjs';
import { semanticMerge } from './semantic-resolution.mjs';
import { isUtf8 } from 'node:buffer';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdtemp, open, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { isSensitivePath } from './sensitive-paths.mjs';
import { workspacePaths } from './ticket-workspace.mjs';
import { confined } from './verification.mjs';
import { fail } from './store.mjs';

const exec = promisify(execFile);
const digest = value => createHash('sha256').update(value).digest('hex');
const maxBytes = 2 * 1024 * 1024;
const markers = /^(?:<{7}|>{7}|={7}|\|{7})(?:\s|$)/m;
const blocked = reason => ({ outcome: 'conflict', reason });

export async function readText(root, path, sha, mode = undefined) {
  const file = await open(await confined(root, path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > maxBytes || (mode !== undefined && (info.mode & 0o777) !== mode)) return null;
    const bytes = await file.readFile();
    if (
      bytes.length > maxBytes ||
      digest(bytes) !== sha ||
      !isUtf8(bytes) ||
      bytes.includes(0) ||
      markers.test(bytes.toString())
    )
      return null;
    return bytes;
  } finally {
    await file.close();
  }
}

export async function verifySemanticFiles(root, files) {
  const directory = await realpath(root);
  for (const file of files) {
    if (!(await readText(directory, file.path, file.sha256)))
      throw fail('Semantic merge changed during verification.', 409);
  }
}

// Only accepted tickets from this project can supply a historical ancestor.
// Require the exact base digest from the requesting copies, never a near match.
export function acceptedRoots(app, project) {
  return app.store
    .all('tickets')
    .filter(
      t =>
        t.projectId === project.id &&
        t.workspace === project.workspace &&
        t.status === 'done' &&
        !t.deletedAt &&
        t.workCopy?.folder === project.path &&
        /^[\w-]+$/.test(t.id)
    )
    .slice(-64)
    .map(t => workspacePaths(app.dataDir, project.id, t.id, project.path).saved);
}
async function ancestor(roots, path, sha, mode) {
  for (const root of roots) {
    try {
      if ((await realpath(root)) !== root) continue;
      const bytes = await readText(root, path, sha, mode);
      if (bytes) return bytes;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return null;
}

// These reasons enter project history. Never expose a child's raw command,
// stderr, working directory or input text.
class GitMergeFailure extends Error {}
function gitFailure(error) {
  if (error.code === 'ENOENT') return 'Git merge-file is unavailable.';
  if (['EACCES', 'EPERM'].includes(error.code)) return 'Permission denied while starting Git merge-file.';
  if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return 'Git merge-file exceeded the output limit.';
  if (error.killed) return 'Git merge-file reached its time limit.';
  if (error.code === 129) return 'Git merge-file rejected its arguments (exit 129).';
  return Number.isInteger(error.code)
    ? 'Git merge-file failed (exit ' + error.code + ').'
    : 'Git merge-file could not run.';
}

// No working repository, custom merge drivers, user configuration or shell.
// Only fixed filenames containing verified text reach the three-way merge.
async function merge(dir, left, right, budget, path, base) {
  const deadline = Math.min(Date.now() + 2500, budget.deadline);
  await writeFile(join(dir, 'left'), left, { mode: 0o600 });
  await writeFile(join(dir, 'right'), right, { mode: 0o600 });
  let output,
    conflicts = 0;
  for (;;) {
    budget.signal?.throwIfAborted();
    const timeout = deadline - Date.now();
    if (timeout <= 0 || --budget.calls < 0) throw new GitMergeFailure('Git merge-file reached the comparison limit.');
    const algorithm = budget.portableGit ? [] : ['--diff-algorithm=histogram'];
    try {
      output = (
        await exec('/usr/bin/git', ['merge-file', '-p', '--diff3', ...algorithm, 'left', 'base', 'right'], {
          cwd: dir,
          env: {
            PATH: '/usr/bin:/bin',
            HOME: dir,
            LC_ALL: 'C',
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_CEILING_DIRECTORIES: dir
          },
          maxBuffer: maxBytes,
          timeout,
          encoding: 'buffer',
          signal: budget.signal
        })
      ).stdout;
      break;
    } catch (error) {
      budget.signal?.throwIfAborted();
      // Git 2.43 lacks this optional flag. Retry only its exact rejection,
      // sharing the original deadline and call allowance for every pair.
      if (
        !budget.portableGit &&
        error.code === 129 &&
        !error.killed &&
        /^error: unknown option [`'"](?:--)?diff-algorithm(?:=histogram)?['"](?:\r?\n|$)/.test(error.stderr?.toString())
      ) {
        budget.portableGit = true;
        continue;
      }
      if (!(error.code > 0 && error.code <= 127 && !error.killed && error.stdout?.toString().includes('<<<<<<< left')))
        throw new GitMergeFailure(gitFailure(error));
      output = error.stdout;
      conflicts = error.code;
      break;
    }
  }
  // Even a clean line merge can produce duplicate dictionary keys.
  const proposal = await semanticMerge(path, dir, [base, left, right], output, conflicts, budget);
  const bytes = conflicts ? proposal?.bytes : output;
  if (bytes && (!isUtf8(bytes) || bytes.length > maxBytes || markers.test(bytes.toString())))
    throw fail('Unsafe merge output.', 409);
  return { bytes, conflicts: conflicts - (proposal?.semantic.resolved ?? 0), semantic: proposal?.semantic };
}

async function reconcile(path, edits, project, current, roots, budget) {
  const { before, mode, baseMode, change } = edits[0].item;
  if (edits.some(({ item }) => item.change !== change || item.before !== before))
    return blocked('Different starting files or a deletion against an edit.');
  if (
    edits.some(({ item }) => item.mode !== mode || item.baseMode !== baseMode) ||
    (before && mode !== undefined && baseMode !== mode) ||
    (current && current.mode !== baseMode)
  )
    return blocked('File permissions changed.');
  if (change === 'deleted')
    return !current || current.sha256 === before
      ? { outcome: 'identical' }
      : blocked('Project changed before deletion.');
  if (!current && before) return blocked('The project removed this file.');
  if (!before && current) return blocked('The project added this file independently.');
  const plan = budget.dependencies;
  const update = plan?.files.find(f => f.path === path);
  if (
    update &&
    (current?.sha256 !== update.base ||
      before !== update.base ||
      edits.filter(e => e.item.after === update.before).length !== 1 ||
      !edits.some(e => e.ticket.id === plan.ticketId && e.item.after === update.before) ||
      !edits.some(e => e.ticket.id === plan.peerId && e.item.after === update.peer))
  )
    return blocked('Dependency inputs changed.');
  const variants = new Map();
  for (const { tree, item, ticket } of edits) {
    let bytes = await readText(tree, path, item.after, mode);
    if (!bytes) return blocked('Requires unchanged UTF-8 text up to 2 MiB without conflict markers.');
    if (update && ticket.id === plan.ticketId) {
      bytes = Buffer.from(renumber(bytes.toString(), plan.from, plan.to));
      if (digest(bytes) !== update.after) return blocked('Dependency changed.');
    }
    if (!variants.has(item.after)) variants.set(item.after, { bytes, ids: [] });
    variants.get(item.after).ids.push(ticket.id);
  }
  let base = current && (await readText(project.path, path, current.sha256, mode));
  if (current && !base) return blocked('Project text or permissions changed, or the file is unsafe to merge.');
  const drift = current && current.sha256 !== before;
  if (drift && !variants.has(current.sha256)) variants.set(current.sha256, { bytes: base, ids: [] });
  if (variants.size === 1) return { outcome: 'identical', sha256: edits[0].item.after };
  if (!before) return blocked('Different additions have no common ancestor.');
  if (drift) base = await ancestor(roots, path, before, mode);
  if (!base) return blocked('No verified copy of the original project file.');
  const dir = await mkdtemp(join(tmpdir(), 'peyton-resolve-'));
  try {
    await writeFile(join(dir, 'base'), base, { mode: 0o600, flag: 'wx' });
    const versions = [...variants.keys()].sort().map(key => variants.get(key));
    // Check every pair so one edit cannot hide a disagreement between two others.
    let result;
    const evidence = [];
    let repairedPair;
    for (let i = 1; i < versions.length; i++) {
      for (let j = 0; j < i; j++) {
        const pair = await merge(dir, versions[j].bytes, versions[i].bytes, budget, path, base);
        if (pair.conflicts)
          return {
            ...blocked('Competing changes in the same section.'),
            conflicts: pair.conflicts,
            semantic: pair.semantic,
            competing: edits
              .map(e => e.ticket.id)
              .filter(id => versions[j].ids.includes(id) || versions[i].ids.includes(id)),
            againstProject: !versions[j].ids.length || !versions[i].ids.length
          };
        if (pair.semantic?.rules.includes('model')) {
          if (repairedPair || drift) return blocked('Only one competing pair per file can be repaired.');
          repairedPair = { i, j, pair };
        }
        if (i === 1) {
          result = pair.bytes;
          if (pair.semantic) evidence.push(pair.semantic);
        }
      }
    }
    // Fold any independent tickets onto the repaired pair, regardless of
    // digest ordering. A later collision cannot request a second proposal.
    let remaining = versions.slice(2);
    if (repairedPair) {
      const { i, j, pair } = repairedPair;
      result = pair.bytes;
      evidence.splice(0, evidence.length, pair.semantic);
      remaining = versions.filter((_, k) => k !== i && k !== j);
    }
    for (const version of remaining) {
      const next = await merge(dir, result, version.bytes, budget, path, base);
      if (next.semantic?.rules.includes('model')) return blocked('Additional conflict after repair.');
      if (next.conflicts)
        return { ...blocked('Combined edits compete.'), conflicts: next.conflicts, semantic: next.semantic };
      if (next.semantic) evidence.push(next.semantic);
      result = next.bytes;
    }
    if (update && !(await verifyReferences(result.toString(), plan, update, dir, budget.signal)))
      return blocked('Repaired references changed.');
    const total = evidence.reduce((n, r) => n + r.total, 0);
    const semantic = total
      ? { total, resolved: total, rules: [...new Set(evidence.flatMap(r => r.rules))], hazards: [] }
      : undefined;
    return { outcome: 'merged', sha256: digest(result), bytes: result, semantic };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// Shared by read-only mission diagnostics and the actual combined candidate.
// Keep file contents out of persisted mission and integration receipts.
export async function resolveChanges(
  project,
  inputs,
  files,
  roots = [],
  signal = undefined,
  repair = undefined,
  dependencies = undefined
) {
  const result = await resolvePaths(project, inputs, files, roots, {
    calls: 64,
    deadline: Date.now() + 10000,
    signal,
    repair,
    dependencies
  });
  if (
    dependencies?.files.some(
      f => !result.report.files.some(item => item.path === f.path && ['merged', 'conflict'].includes(item.outcome))
    )
  )
    throw fail('Missing dependency.', 409);
  return result;
}

// Try leaving out either side of the first contested edit. The same budget
// covers both comparisons. These are suggestions only, never test authority.
export async function compareSelection(project, inputs, files, roots, all) {
  const budget = { calls: 64, deadline: Date.now() + 10000, signal: undefined };
  const { report } = await resolvePaths(project, inputs, files, roots, budget);
  const competing = report.files.find(f => f.competing)?.competing;
  const alternatives = [];
  if (inputs.length >= 3 && competing?.length === 2) {
    const done = new Set(
      all.filter(t => t.projectId === project.id && t.status === 'done' && !t.deletedAt).map(t => t.id)
    );
    for (const id of competing) {
      const group = inputs.filter(i => i.ticket.id !== id);
      const ids = group.map(i => i.ticket.id);
      if (group.some(({ ticket }) => ticket.dependencies?.some(d => !done.has(d) && !ids.includes(d)))) continue;
      const check = await resolvePaths(project, group, files, roots, budget);
      if (!check.report.blocked) alternatives.push(ids);
    }
  }
  return { ...report, alternatives };
}
async function resolvePaths(project, inputs, files, roots, budget) {
  const { signal } = budget;
  const paths = new Map(),
    overrides = new Map();
  for (const { tree, changes, ticket } of inputs)
    for (const item of changes) {
      if (isSensitivePath(item.path)) throw fail('Integration excludes sensitive paths.', 409);
      if (!paths.has(item.path)) paths.set(item.path, []);
      paths.get(item.path).push({ tree, item, ticket });
    }
  const report = { count: 0, drift: 0, resolved: 0, blocked: 0, files: [] };

  for (const [path, edits] of paths) {
    const current = Object.hasOwn(files, path) ? files[path] : undefined;
    const drift = edits.some(
      ({ item }) =>
        (item.before !== current?.sha256 && item.after !== current?.sha256) ||
        (current && item.before && current.mode !== item.baseMode)
    );
    if (edits.length < 2 && !drift) continue;
    if (edits.length > 1) report.count++;
    if (drift) report.drift++;
    if (report.files.length >= 30 || Date.now() >= budget.deadline) {
      report.blocked++;
      continue;
    }
    signal?.throwIfAborted();
    let resolution;
    try {
      resolution = await reconcile(path, edits, project, current, roots, budget);
    } catch (error) {
      signal?.throwIfAborted();
      resolution = blocked(
        error instanceof GitMergeFailure
          ? error.message
          : 'Could not verify a safe merge. Check the syntax, local parsers and comparison limits.'
      );
    }
    const { bytes, ...details } = resolution;
    if (details.outcome === 'conflict') report.blocked++;
    else report.resolved++;
    if (bytes) overrides.set(path, bytes);
    report.files.push({ path, ticketIds: edits.map(e => e.ticket.id), drift, ...details });
  }
  return { report, overrides };
}
