import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rmdir, unlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { isSensitivePath } from './sensitive-paths.mjs';
import { fail } from './store.mjs';
import { untrackedNames } from './ticket-workspace.mjs';

const ignored = new Set([...untrackedNames, '__pycache__'].map(name => name.toLowerCase()));
const segment = /^[a-zA-Z0-9_][a-zA-Z0-9_-]*$/;
const device = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const extensions = new Set(['js', 'mjs', 'cjs', 'py', 'css']);
const conflict = () => fail('The parallel module conflicts with existing files or its destination changed.', 409);

// Check every prefix, so two files cannot select differently cased versions
// of one directory even on a case-sensitive development volume.
export function validateGoalPaths(paths) {
  if (!Array.isArray(paths) || !paths.length || paths.length > 3) throw fail('Declare one to three new module files.');
  const seen = new Map();
  return [...paths].map(path => {
    if (typeof path !== 'string' || path.length > 200 || isSensitivePath(path))
      throw fail('Use a safe relative module path of at most 200 characters.');
    const parts = path.split('/');
    let prefix = '';
    for (const [index, part] of parts.entries()) {
      const final = index === parts.length - 1;
      const names = part.split('.');
      if (final) {
        if (names.length < 2 || !extensions.has(names.pop()))
          throw fail('Use .js, .mjs, .cjs, .py or .css for module files.');
      } else if (names.length !== 1 || ignored.has(part.toLowerCase())) throw fail('Use a tracked module directory.');
      if (device.test(names[0]) || names.some(name => !segment.test(name)))
        throw fail('Use simple relative module paths.');
      prefix += part;
      const key = prefix.toLowerCase();
      if (seen.has(key) && (final || seen.get(key) !== prefix))
        throw fail('Module paths must be distinct and agree on casing.');
      seen.set(key, prefix);
      prefix += '/';
    }
    return path;
  });
}

function moduleContents(paths, files) {
  if (!Array.isArray(files) || files.length !== paths.length) throw fail('Return exactly the declared module files.');
  const contents = new Map();
  let total = 0;
  for (const file of files) {
    if (
      !file ||
      typeof file !== 'object' ||
      Array.isArray(file) ||
      Object.keys(file).length !== 2 ||
      !Object.hasOwn(file, 'path') ||
      !Object.hasOwn(file, 'content') ||
      !paths.includes(file.path) ||
      contents.has(file.path)
    )
      throw fail('Return exactly the declared module files.');
    const { path, content } = file;
    if (
      typeof content !== 'string' ||
      content.length > 32000 ||
      !content.trim() ||
      content.includes('\0') ||
      !content.isWellFormed() ||
      (total += Buffer.byteLength(content)) > 32000
    )
      throw fail('Module files must contain nonempty UTF-8 text up to 32,000 bytes in total.');
    contents.set(path, Buffer.from(content));
  }
  return contents;
}

const same = (a, b) => a.dev === b.dev && a.ino === b.ino;
async function directory(path, expected = null) {
  const info = await lstat(path, { bigint: true });
  if (!info.isDirectory() || (expected && !same(expected, info)) || (await realpath(path)) !== path) throw conflict();
  return info;
}

async function entry(parent, name) {
  await directory(parent.path, parent.info);
  const matches = (await readdir(parent.path)).filter(
    item => item.normalize('NFKC').toLowerCase() === name.toLowerCase()
  );
  if (matches.length > 1 || (matches.length === 1 && matches[0] !== name)) throw conflict();
  return matches.length === 1;
}

function check(signal) {
  if (signal?.aborted) throw signal.reason ?? new DOMException('Module integration cancelled.', 'AbortError');
}

// All workers have exited. Preflight every destination first, then use
// exclusive creation, including for missing directories. No rename can
// replace a primary worker's file. Keep handles open to identify our inodes
// on rollback, even if a path has since been replaced.
export async function addGoalFiles(root, paths, files, signal) {
  check(signal);
  const declared = validateGoalPaths(paths);
  const contents = moduleContents(declared, files);
  if (typeof root !== 'string' || !isAbsolute(root) || root === '/') throw conflict();
  const base = { path: root, info: await directory(root) };
  const folders = new Map(),
    outputs = [];
  for (const path of declared) {
    check(signal);
    const parts = path.split('/'),
      leaf = parts.pop();
    let parent = base;
    for (const name of parts) {
      const full = join(parent.path, name);
      if (!folders.has(full)) {
        const exists = parent.info && (await entry(parent, name));
        folders.set(full, { path: full, name, parent, info: exists ? await directory(full) : null });
      }
      parent = folders.get(full);
    }
    if (parent.info && (await entry(parent, leaf))) throw conflict();
    outputs.push({ parent, name: leaf, path: join(parent.path, leaf), content: contents.get(path) });
  }

  const created = [],
    handles = [];
  try {
    for (const folder of folders.values()) {
      if (folder.info) continue;
      check(signal);
      if (await entry(folder.parent, folder.name)) throw conflict();
      await mkdir(folder.path, { mode: 0o700 });
      folder.info = await directory(folder.path);
      created.push(folder);
    }
    for (const item of outputs) {
      check(signal);
      if (await entry(item.parent, item.name)) throw conflict();
      const handle = await open(
        item.path,
        constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600
      );
      handles.push(handle);
      item.handle = handle;
      item.info = await handle.stat({ bigint: true });
      created.push(item);
      await directory(item.parent.path, item.parent.info);
      check(signal);
      await handle.writeFile(item.content);
      await handle.sync();
    }
    for (const item of outputs) {
      if (!(await entry(item.parent, item.name))) throw conflict();
      const info = await lstat(item.path, { bigint: true });
      if (!same(info, item.info) || info.nlink !== 1n || info.size !== BigInt(item.content.length)) throw conflict();
      const actual = Buffer.alloc(item.content.length);
      const { bytesRead } = await item.handle.read(actual, 0, actual.length, 0);
      if (bytesRead !== actual.length || !actual.equals(item.content)) throw conflict();
    }
    check(signal);
    await Promise.all(handles.map(handle => handle.close()));
    return declared;
  } catch (error) {
    const failures = [];
    for (const item of created.reverse()) {
      try {
        await directory(item.parent.path, item.parent.info);
        const info = await lstat(item.path, { bigint: true });
        if (!same(info, item.info)) continue;
        if (info.isDirectory()) await rmdir(item.path);
        else await unlink(item.path);
      } catch (e) {
        // A missing file or a directory now holding unrelated work is safe
        // to leave alone. Never recursively remove a shared directory.
        if (!['ENOENT', 'ENOTEMPTY'].includes(e.code)) failures.push(e);
      }
    }
    await Promise.allSettled(handles.map(handle => handle.close()));
    if (failures.length) throw new AggregateError([error, ...failures], 'Parallel module rollback was incomplete.');
    throw error;
  }
}
