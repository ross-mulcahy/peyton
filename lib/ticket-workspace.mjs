import { isolateCompilerCaches } from './compiler-cache.mjs';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { isSensitivePath } from './sensitive-paths.mjs';
import { constants, createReadStream } from 'node:fs';
import {
  open,
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  rename,
  writeFile,
  chmod
} from 'node:fs/promises';
import { basename, dirname, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';

// A separate working copy of the project folder for each ticket.
// See docs/design/ticket-workspaces.md. Nothing here touches the project
// folder except applyWorkspace and revertWorkspace, which only write the files
// a ticket changed, after checking each one is still what the ticket started from.

const exec = promisify(execFile);
export const workspaceVersion = 'ticket-workspace-v1';
// Copied into the working copy (so builds stay warm) but never tracked or applied back.
export const untrackedNames = new Set([
  '.git',
  'node_modules',
  '.build',
  'build',
  'dist',
  'DerivedData',
  '.peyton-test-output',
  '.DS_Store'
]);
export const workspaceLimits = Object.freeze({ files: 50000, bytes: 2 * 1024 * 1024 * 1024 });

export const goalWorkspaceLimits = Object.freeze({ files: 5000, bytes: 64 * 1024 * 1024 });

const fail = (message, code = 'workspace') => Object.assign(new Error(message), { status: 409, code });

/**
 * Where a ticket's working copy and its records live. The records stay in
 * Peyton's data folder, out of workers' and checks' reach. The copy sits in a
 * hidden folder beside the project folder: on the same volume (so it can be a
 * clone), outside Peyton's data folder and ~/Library (which checks cannot
 * read), and outside the project folder (so the project's own tools never
 * pick it up).
 * @param {string} dataDir
 * @param {string} projectId
 * @param {string} ticketId
 * @param {string} folder the project folder
 */
export function workspacePaths(dataDir, projectId, ticketId, folder) {
  const root = join(dataDir, 'workspaces', projectId, ticketId);
  return {
    root,
    tree: join(dirname(folder), '.peyton-tickets', basename(folder), ticketId),
    manifest: join(root, 'base.json'),
    applied: join(root, 'applied.json'),
    saved: join(root, 'saved')
  };
}

async function sha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

// Keep only a handful of reads or clones in flight. Drain a failed batch
// before its caller removes the staging directory. Preserve the v1 traversal
// order because the fingerprint includes the order of paths.
async function bounded(items, operation) {
  for (let i = 0; i < items.length; i += 8) {
    const results = await Promise.allSettled(items.slice(i, i + 8).map(operation));
    const failed = results.find(r => r.status === 'rejected');
    if (failed) throw failed.reason;
  }
}

async function trackedFiles(folder, limits, goal, exact = false) {
  if (goal)
    limits = {
      files: Math.min(goalWorkspaceLimits.files, limits.files),
      bytes: Math.min(goalWorkspaceLimits.bytes, limits.bytes)
    };
  const paths = [];
  let bytes = 0;
  const tooLarge = () =>
    fail(
      `The project folder is too large for a ticket working copy (over ${limits.files} files or ${Math.round(limits.bytes / 1024 / 1024)} MB tracked).`,
      'too_large'
    );
  const walk = async directory => {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (goal && !entry.isDirectory() && !entry.isFile())
        throw fail('Build inputs must be regular files without links.');
      if (untrackedNames.has(entry.name)) {
        if (exact) throw fail('Unexpected files in the build copy.');
        continue;
      }
      const full = join(directory, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) {
        if (paths.length >= limits.files) throw tooLarge();
        const path = relative(folder, full).split(sep).join('/');
        if (goal && (path.startsWith('..') || isSensitivePath(path, { extra: /^node_modules$/i })))
          throw fail('Build inputs must be non-sensitive project files.');
        paths.push({ path, full });
      }
    }
  };
  if (goal && (await realpath(folder)) !== folder) throw fail('Build folder changed.');
  await walk(folder);
  await bounded(paths, async item => {
    const info = await lstat(item.full);
    if (
      !info.isFile() ||
      (goal && (info.nlink !== 1 || (info.mode & 0o7000) !== 0 || (await realpath(item.full)) !== item.full))
    )
      throw fail('Invalid build input. Use regular files without links.');
    bytes += info.size;
    if (bytes > limits.bytes) throw tooLarge();
    item.size = info.size;
    item.mode = info.mode & 0o777;
  });
  return paths;
}

/**
 * Tracked files under a folder: relative POSIX path → { size, sha256, mode }.
 * Shared projects skip symlinks. Goal snapshots reject links and sensitive files.
 * @param {string} folder
 * @param {{limits?:{files:number,bytes:number},goal?:boolean,exact?:boolean,capture?:Map<string,Buffer>}} [options]
 */
export async function scanFolder(
  folder,
  { goal = false, limits = goal ? goalWorkspaceLimits : workspaceLimits, capture, exact = false } = {}
) {
  const paths = await trackedFiles(folder, limits, goal, exact);
  await bounded(paths, async item => {
    if (!goal && !capture && item.size > 256 * 1024) {
      item.sha256 = await sha256(item.full);
      return;
    }
    const file = await open(item.full, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size !== item.size || (info.mode & 0o777) !== item.mode || (goal && info.nlink !== 1))
        throw fail('Build input changed while reading it.', 'stale_evidence');
      // Bound the read even if another process grows the file after stat.
      const bytes = Buffer.allocUnsafe(item.size);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, null);
        if (!bytesRead) throw fail('Build input changed while reading it.', 'stale_evidence');
        offset += bytesRead;
      }
      if (goal && (await file.stat()).ctimeMs !== info.ctimeMs)
        throw fail('Build input changed while reading it.', 'stale_evidence');
      item.sha256 = createHash('sha256').update(bytes).digest('hex');
      if (capture) item.bytes = bytes;
    } finally {
      await file.close();
    }
  });
  /** @type {Record<string,{size:number,sha256:string,mode:number}>} */
  const files = Object.fromEntries(
    paths.map(({ path, size, sha256, mode, bytes }) => {
      if (capture) capture.set(path, bytes);
      return [path, { size, sha256, mode }];
    })
  );
  return files;
}

// Fingerprint exactly the set of regular files eligible for application.
export const treeFingerprint = files => createHash('sha256').update(JSON.stringify(files)).digest('hex');

export async function assertTree(folder, expected, options = {}) {
  const files = await scanFolder(folder, options);
  if (expected && treeFingerprint(files) !== expected)
    throw fail('The tested ticket copy changed. Recheck the new files before continuing.', 'stale_evidence');
  return files;
}

/**
 * A goal inherits only verified tracked files, never caches, dependencies,
 * symlinks or VCS metadata. COPYFILE_FICLONE_FORCE requests independent
 * copy-on-write inodes. On another filesystem fall back to exclusive copies.
 * Verify bytes and modes in both trees before exposing the new copy.
 * @param {string} source
 * @param {string} target
 * @param {object|string} files Expected inventory or a verified tree fingerprint.
 * @param {{limits?:{files:number,bytes:number}}} [options]
 */
export async function copyTrackedSnapshot(source, target, files, { limits = goalWorkspaceLimits } = {}) {
  const expected = typeof files === 'string' ? files : treeFingerprint(files);
  if (
    (await realpath(target)) !== target ||
    (await readdir(target)).length ||
    target === source ||
    target.startsWith(source + sep)
  )
    throw fail('Build destination must be a separate empty folder.');
  const paths = await trackedFiles(source, limits, true);
  const groups = new Map();
  for (const item of paths) {
    const dir = dirname(join(target, item.path));
    if (!groups.has(dir)) groups.set(dir, []);
    groups.get(dir).push(item.full);
  }
  await bounded([...groups.keys()], async dir => {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if ((await realpath(dir)) !== dir) throw fail('Build destination changed.');
  });
  let clone = true;
  // Node's forced reflink flag returns ENOSYS on macOS. Request the
  // native clone in bounded argument lists without traversing caches.
  if (process.platform === 'darwin') {
    const batches = [];
    for (const [dir, files] of groups)
      for (let i = 0; i < files.length; i += 96) batches.push([...files.slice(i, i + 96), dir]);
    await bounded(batches, args => exec('/bin/cp', ['-cnp', ...args], { timeout: 60000 }));
  } else
    await bounded(paths, async item => {
      const out = join(target, item.path);
      if (clone) {
        try {
          await copyFile(item.full, out, constants.COPYFILE_FICLONE_FORCE | constants.COPYFILE_EXCL);
          return;
        } catch (error) {
          if (!['ENOTSUP', 'EOPNOTSUPP', 'EINVAL', 'EXDEV', 'ENOSYS'].includes(error.code)) throw error;
          clone = false;
        }
      }
      await copyFile(item.full, out, constants.COPYFILE_EXCL);
    });
  const copied = await scanFolder(target, { limits, goal: true, exact: true });
  if (
    treeFingerprint(copied) !== expected ||
    treeFingerprint(await scanFolder(source, { limits, goal: true })) !== expected
  )
    throw fail('The tested ticket copy changed. Recheck the new files before continuing.', 'stale_evidence');
  return { files: copied, method: clone ? 'clone' : 'copy' };
}

/** Copy a folder, as an APFS clone where possible. Returns how it was copied. */
async function copyTree(source, target) {
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  if (process.platform === 'darwin') {
    try {
      await exec('/bin/cp', ['-cRp', source + '/', target], { timeout: 600000 });
      return 'clone';
    } catch {
      await rm(target, { recursive: true, force: true });
    }
    await exec('/bin/cp', ['-Rp', source + '/', target], { timeout: 600000 });
    return 'copy';
  }
  await mkdir(target, { mode: 0o700 });
  await exec('cp', ['-a', '--reflink=auto', source + '/.', target], { timeout: 600000 });
  return 'copy';
}

/**
 * Make a ticket's working copy of the project folder `folder`, copied from
 * `source` (the folder itself, or a prerequisite ticket's working copy), and
 * record what it started from.
 * @param {{ dataDir: string, projectId: string, ticketId: string, folder: string, source?: string, basedOn?: string | null, goalTree?:string, adopted?:boolean, generatedJourney?:boolean, privateApp?:boolean, limits?: { files: number, bytes: number } }} options
 */
export async function createWorkspace({
  dataDir,
  projectId,
  ticketId,
  folder,
  source = folder,
  basedOn = null,
  goalTree,
  adopted = false,
  generatedJourney = false,
  privateApp = false,
  limits
}) {
  const paths = workspacePaths(dataDir, projectId, ticketId, folder);
  try {
    await lstat(paths.root);
    throw fail('This ticket already has a working copy.', 'exists');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  await mkdir(paths.root, { recursive: true, mode: 0o700 });
  const incoming = `${paths.tree}.incoming`;
  let ownIncoming = false,
    installed = false;
  try {
    if (goalTree !== undefined || adopted) {
      for (const path of [dirname(dirname(incoming)), dirname(incoming)]) {
        await mkdir(path, { mode: 0o700 }).catch(error => {
          if (error.code !== 'EEXIST') throw error;
        });
        if ((await realpath(path)) !== path) throw fail('Working copy parent must not be a symbolic link.');
      }
    }
    try {
      await lstat(paths.tree);
      throw fail('A working copy folder for this ticket already exists beside the project folder.', 'exists');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (goalTree === undefined && !adopted) await rm(incoming, { recursive: true, force: true });
    let copied;
    if (adopted) {
      // Copy only the bytes that passed screening, never clone a repository
      // containing credentials, private dependencies, links or ignored data.
      const { adoptionFiles } = await import('./adoption.mjs');
      const files = await adoptionFiles(source, dataDir, privateApp);
      if (!files.size) throw fail('This adopted project no longer has any eligible source.');
      await mkdir(incoming, { mode: 0o700 });
      ownIncoming = true;
      for (const [name, file] of files) {
        const out = join(incoming, name);
        await mkdir(dirname(out), { recursive: true, mode: 0o700 });
        await writeFile(out, file.data, { flag: 'wx', mode: 0o600 });
        await chmod(out, file.mode);
      }
      copied = { method: 'copy', files: await scanFolder(incoming, { limits, goal: true, exact: true }) };
      for (const [name, file] of files)
        if (copied.files[name]?.sha256 !== file.sha256) throw fail('The screened source changed while copying it.');
    } else if (goalTree !== undefined) {
      await mkdir(incoming, { mode: 0o700 });
      ownIncoming = true;
      copied = await copyTrackedSnapshot(source, incoming, goalTree, { limits });
    } else ownIncoming = true;
    const method = copied?.method ?? (await copyTree(source, incoming));
    // macOS exposes temporary roots through /var. Keep the clone itself subject to the no-symlink check.
    await isolateCompilerCaches(join(await realpath(dirname(incoming)), basename(incoming)));
    await rename(incoming, paths.tree);
    installed = true;
    // The manifest describes the copy itself, so a change to the project
    // folder while copying cannot make the two disagree.
    const base = copied?.files ?? (await scanFolder(paths.tree, { limits }));
    const record = {
      version: workspaceVersion,
      projectId,
      ticketId,
      source,
      basedOn,
      ...(adopted ? { adopted: true } : {}),
      ...(adopted && privateApp ? { privateApp: true } : {}),
      ...(adopted && generatedJourney && !copied.files['peyton.browser.json'] ? { generatedJourney: true } : {}),
      method,
      createdAt: new Date().toISOString(),
      files: base
    };
    await writeFile(paths.manifest, JSON.stringify(record), { mode: 0o600, flag: 'wx' });
    return {
      version: workspaceVersion,
      path: paths.tree,
      basedOn,
      method,
      createdAt: record.createdAt,
      ...(record.generatedJourney ? { generatedJourney: true } : {}),
      files: Object.keys(base).length
    };
  } catch (error) {
    await rm(paths.root, { recursive: true, force: true });
    if (ownIncoming) await rm(incoming, { recursive: true, force: true });
    if (installed) await rm(paths.tree, { recursive: true, force: true });
    throw error;
  }
}

async function readManifest(paths) {
  const record = JSON.parse(await readFile(paths.manifest, 'utf8'));
  if (record.version !== workspaceVersion) throw fail('This working copy was made by a different Peyton version.');
  return record;
}

/** What the ticket changed in its working copy, against what it started from. */
export async function workspaceChanges({ dataDir, projectId, ticketId, folder }, includeBaseMode = false) {
  const paths = workspacePaths(dataDir, projectId, ticketId, folder);
  const { files: base } = await readManifest(paths);
  return changesBetween(base, await scanFolder(paths.tree), includeBaseMode);
}

export function changesBetween(base, now, includeBaseMode = false) {
  const changes = [];
  for (const [path, file] of Object.entries(now))
    if (!Object.hasOwn(base, path)) changes.push({ path, change: 'added', after: file.sha256, mode: file.mode });
    else if (base[path].sha256 !== file.sha256 || base[path].mode !== file.mode)
      changes.push({ path, change: 'modified', before: base[path].sha256, after: file.sha256, mode: file.mode });
  for (const [path, file] of Object.entries(base))
    if (!Object.hasOwn(now, path)) changes.push({ path, change: 'deleted', before: file.sha256 });
  if (includeBaseMode) for (const item of changes) item.baseMode = base[item.path]?.mode;
  return changes.sort((a, b) => (a.path < b.path ? -1 : 1));
}

async function currentHash(full) {
  try {
    const info = await lstat(full);
    if (!info.isFile()) return { kind: 'other' };
    return { kind: 'file', sha256: await sha256(full) };
  } catch (error) {
    if (error.code === 'ENOENT') return { kind: 'missing' };
    throw error;
  }
}

const inside = (root, path) => {
  const full = join(root, ...path.split('/'));
  const rel = relative(root, full);
  if (!rel || rel.startsWith('..') || rel.split(sep).some(part => untrackedNames.has(part)))
    throw fail(`Refusing an unsafe path: ${path}`);
  return full;
};
// A folder on the way to a project file must be a real folder, never a
// symlink that would send the write somewhere else.
async function noLinksOnTheWay(root, path) {
  const parts = path.split('/').slice(0, -1);
  let at = root;
  for (const part of parts) {
    at = join(at, part);
    try {
      if ((await lstat(at)).isSymbolicLink()) throw fail(`Refusing to write through a symlinked folder: ${path}`);
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
  }
}

/**
 * Apply a ticket's changes to the project folder. All or nothing: if any
 * project file no longer matches what the ticket started from, nothing is
 * written and the conflicting files are returned. Afterwards the copy's
 * starting point moves to what was applied, so a reopened ticket's next
 * acceptance applies only its new changes; only the latest apply can be reverted.
 * @param {{ dataDir: string, projectId: string, ticketId: string, target: string, expectedTree?: string }} options
 */
export async function applyWorkspace({ dataDir, projectId, ticketId, target, expectedTree }) {
  const paths = workspacePaths(dataDir, projectId, ticketId, target);
  const manifest = await readManifest(paths);
  const changes = changesBetween(
    manifest.files,
    await assertTree(paths.tree, expectedTree, { goal: manifest.adopted === true })
  );
  if (manifest.adopted && changes.length) {
    const { checkAdoptionChanges } = await import('./adoption.mjs');
    await checkAdoptionChanges({
      tree: paths.tree,
      target,
      dataDir,
      changes,
      generatedJourney: manifest.generatedJourney === true,
      privateApp: manifest.privateApp === true
    });
  }
  const conflicts = [];
  for (const item of changes) {
    await noLinksOnTheWay(target, item.path);
    if (manifest.adopted && item.change === 'added') {
      try {
        await lstat(inside(target, item.path));
        conflicts.push(item.path);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      continue;
    }
    const now = await currentHash(inside(target, item.path));
    const expected = item.change === 'added' ? { kind: 'missing' } : { kind: 'file', sha256: item.before };
    if (now.kind !== expected.kind || now.sha256 !== expected.sha256)
      // Already identical to what the ticket wants is not a conflict.
      if (!(item.change === 'deleted' ? now.kind === 'missing' : now.kind === 'file' && now.sha256 === item.after))
        conflicts.push(item.path);
  }
  if (conflicts.length) return { status: 'conflict', conflicts, changes };
  if (!changes.length) return { status: 'applied', changes: [], appliedAt: new Date().toISOString() };
  await rm(paths.saved, { recursive: true, force: true });
  await mkdir(paths.saved, { recursive: true, mode: 0o700 });
  const done = [];
  try {
    for (const item of changes) {
      const full = inside(target, item.path);
      const before = await currentHash(full);
      if (before.kind === 'file') {
        const keep = join(paths.saved, ...item.path.split('/'));
        await mkdir(dirname(keep), { recursive: true, mode: 0o700 });
        await copyFile(full, keep);
      }
      done.push({ ...item, had: before.kind === 'file' });
      if (item.change === 'deleted') await rm(full, { force: true });
      else {
        await mkdir(dirname(full), { recursive: true });
        const temporary = `${full}.peyton-${process.pid}-${Date.now()}`;
        try {
          await copyFile(join(paths.tree, ...item.path.split('/')), temporary);
          if ((await sha256(temporary)) !== item.after) throw fail('The ticket copy changed while being applied.');
          await chmod(temporary, item.mode);
          await rename(temporary, full);
        } finally {
          await rm(temporary, { force: true });
        }
      }
    }
  } catch (error) {
    await restore(paths, target, done).catch(() => {});
    throw error;
  }
  const record = {
    version: workspaceVersion,
    appliedAt: new Date().toISOString(),
    target,
    changes: done,
    previousBase: manifest.files
  };
  const files = { ...manifest.files };
  for (const item of done)
    if (item.change === 'deleted') delete files[item.path];
    else files[item.path] = { ...(files[item.path] ?? {}), sha256: item.after, mode: item.mode };
  await writeFile(paths.applied, JSON.stringify(record), { mode: 0o600 });
  await writeFile(paths.manifest, JSON.stringify({ ...manifest, files }), { mode: 0o600 });
  return { status: 'applied', changes: done, appliedAt: record.appliedAt };
}

async function restore(paths, target, done) {
  for (const item of [...done].reverse()) {
    const full = inside(target, item.path);
    if (item.had) {
      await mkdir(dirname(full), { recursive: true });
      await copyFile(join(paths.saved, ...item.path.split('/')), full);
    } else await rm(full, { force: true });
  }
}

/**
 * Undo an applied ticket. Stops, writing nothing, if any file it wrote has
 * changed since (another ticket or the owner edited it).
 * @param {{ dataDir: string, projectId: string, ticketId: string, target: string }} options
 */
export async function revertWorkspace({ dataDir, projectId, ticketId, target }) {
  const paths = workspacePaths(dataDir, projectId, ticketId, target);
  const record = JSON.parse(await readFile(paths.applied, 'utf8'));
  const manifest = await readManifest(paths);
  if (manifest.adopted) {
    const { checkAdoptionChanges } = await import('./adoption.mjs');
    const changes = record.changes.map(item => ({
      path: item.path,
      change: item.change === 'deleted' ? 'added' : item.change === 'added' ? 'deleted' : 'modified',
      after: item.before
    }));
    await checkAdoptionChanges({
      tree: paths.saved,
      target,
      dataDir,
      changes,
      generatedJourney: manifest.generatedJourney === true,
      privateApp: manifest.privateApp === true
    });
  }
  const changed = [];
  for (const item of record.changes) {
    await noLinksOnTheWay(target, item.path);
    const now = await currentHash(inside(target, item.path));
    const ok = item.change === 'deleted' ? now.kind === 'missing' : now.kind === 'file' && now.sha256 === item.after;
    if (!ok) changed.push(item.path);
  }
  if (changed.length) return { status: 'conflict', conflicts: changed };
  await restore(paths, target, record.changes);
  await writeFile(paths.manifest, JSON.stringify({ ...manifest, files: record.previousBase }), { mode: 0o600 });
  await rm(paths.applied, { force: true });
  return { status: 'reverted', changes: record.changes };
}

/** Whether the latest apply can still be reverted. */
export async function canRevert({ dataDir, projectId, ticketId, folder }) {
  try {
    await lstat(workspacePaths(dataDir, projectId, ticketId, folder).applied);
    return true;
  } catch {
    return false;
  }
}

/** Whether the working copy folder is still there (a restored backup has the record, not the copy). */
export async function workspacePresent({ dataDir, projectId, ticketId, folder }) {
  const paths = workspacePaths(dataDir, projectId, ticketId, folder);
  try {
    return (await lstat(paths.tree)).isDirectory() && (await lstat(paths.manifest)).isFile();
  } catch {
    return false;
  }
}

/** Delete the working copy. Keeps the applied record and saved files unless `all`. */
export async function discardWorkspace({ dataDir, projectId, ticketId, folder, all = false }) {
  const paths = workspacePaths(dataDir, projectId, ticketId, folder);
  await rm(paths.tree, { recursive: true, force: true });
  await rm(`${paths.tree}.incoming`, { recursive: true, force: true });
  if (all) await rm(paths.root, { recursive: true, force: true });
}
