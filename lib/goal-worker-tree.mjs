import { chmod, mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isSensitivePath } from './sensitive-paths.mjs';
import { scanFolder, treeFingerprint, untrackedNames } from './ticket-workspace.mjs';

// Remote work is a subset of a goal snapshot. Keep large projects and opaque assets on the coordinator.
const limits = { files: 1000, bytes: 4 * 1024 * 1024 };
const inventory = (folder, capture = undefined) => scanFolder(folder, { goal: true, exact: true, limits, capture });
const invalid = () => Error('Private worker source is unsafe, changed or outside the transfer limits.');
const ignored = new Set([...untrackedNames].map(name => name.toLowerCase()));
const suspicious =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:gh[pousr]_|github_pat_|sk-(?:proj-)?|AKIA)[a-zA-Z0-9_-]{16,}|(?:api[_-]?key|password|authorization|access[_-]?token)\s*[:=]\s*['"]?[^\s'"]{12,}/i;
export function transferText(text) {
  return typeof text === 'string' && text.isWellFormed() && !text.includes('\0') && !suspicious.test(text);
}

function check(entries) {
  if (!Array.isArray(entries) || entries.length > limits.files) throw invalid();
  const names = new Map();
  let total = 0;
  for (const { path, text, mode } of entries) {
    if (
      typeof path !== 'string' ||
      path.length > 240 ||
      isSensitivePath(path, {
        extra:
          /^(?:private|id_rsa|id_ed25519|oauth|secrets?|passwords?|credentials?|auth\.json|access_tokens?|tokens?)(?:[._-].*)?$/i
      }) ||
      !transferText(path) ||
      !transferText(text) ||
      (total += Buffer.byteLength(text)) > limits.bytes ||
      !Number.isInteger(mode) ||
      mode < 0o400 ||
      mode > 0o777
    )
      throw invalid();
    const parts = path.split('/');
    if (parts.length > 24) throw invalid();
    let prefix = '';
    for (const [i, name] of parts.entries()) {
      if (!/^[A-Za-z0-9_][A-Za-z0-9_ .-]*$/.test(name) || /[ .]$/.test(name) || ignored.has(name.toLowerCase()))
        throw invalid();
      prefix += '/' + name;
      const key = prefix.toLowerCase();
      if (names.has(key) && (names.get(key) !== prefix || i === parts.length - 1)) throw invalid();
      names.set(key, i === parts.length - 1 ? null : prefix);
    }
  }
}

export async function packTree(folder) {
  const capture = new Map();
  const files = await inventory(folder, capture);
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const entries = Object.entries(files).map(([path, file]) => ({
    path,
    mode: file.mode,
    text: decoder.decode(capture.get(path))
  }));
  check(entries);
  return { entries, hash: treeFingerprint(files) };
}

// Only write into a newly-created private directory. Verify the resulting bytes,
// modes and file order using the same inventory as the local verification path.
export async function unpackTree(folder, tree) {
  check(tree.entries);
  await mkdir(folder, { mode: 0o700 });
  if ((await realpath(folder)) !== folder) throw invalid();
  for (const { path, mode, text } of tree.entries) {
    const target = join(folder, path);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    if ((await realpath(dirname(target))) !== dirname(target)) throw invalid();
    await writeFile(target, text, { flag: 'wx', mode: 0o600 });
    await chmod(target, mode);
  }
  if (treeFingerprint(await inventory(folder)) !== tree.hash) throw invalid();
}

// Never apply partial results to the private copy. Under the existing single
// ticket writer, stage, re-check after moving aside, then install or restore.
export async function importTree(folder, base, tree, signal) {
  const scratch = await mkdtemp(join(dirname(folder), '.guest-'));
  const next = join(scratch, 'next'),
    previous = join(scratch, 'previous');
  let held = false;
  try {
    await unpackTree(next, tree);
    if (treeFingerprint(await inventory(folder)) !== base) throw invalid();
    signal.throwIfAborted();
    if (tree.hash === base) return;
    await rename(folder, previous);
    held = true;
    try {
      if (treeFingerprint(await inventory(previous)) !== base) throw invalid();
      signal.throwIfAborted();
      await rename(next, folder);
      held = false;
    } catch (error) {
      await rename(previous, folder);
      held = false;
      throw error;
    }
  } finally {
    if (!held) await rm(scratch, { recursive: true, force: true });
  }
}
