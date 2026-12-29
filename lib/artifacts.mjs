import { scanFolder, treeFingerprint } from './ticket-workspace.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { open, mkdir, writeFile, realpath, lstat, mkdtemp, rm } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join, relative, resolve, isAbsolute, basename, extname } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { fail } from './store.mjs';
import { isSensitivePath } from './sensitive-paths.mjs';
import { assessTestChanges, isTestFile } from './test-integrity.mjs';

const exec = promisify(execFile);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const FILE_LIMIT = 4 * 1024 * 1024;
const CAPTURE_LIMIT = 6 * 1024 * 1024;
const CAPTURE_FILES = 40;
const BASELINE_LIMIT = 16 * 1024 * 1024;
const sensitive = path => isSensitivePath(path);
const isText = bytes => {
  try {
    return !bytes.includes(0) && typeof new TextDecoder('utf-8', { fatal: true }).decode(bytes) === 'string';
  } catch {
    return false;
  }
};

async function readProjectFile(root, path) {
  const absolute = resolve(root, path);
  const lexical = relative(root, absolute);
  if (!lexical || lexical.startsWith('..') || isAbsolute(lexical) || sensitive(lexical))
    throw new Error('Outside the project or a sensitive configuration file.');
  const actual = await realpath(absolute);
  const rel = relative(root, actual);
  if (rel.startsWith('..') || isAbsolute(rel) || sensitive(rel) || actual !== absolute)
    throw new Error('Symbolic links and files outside the project are not captured.');
  const file = await open(actual, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > FILE_LIMIT)
      throw new Error('File is not regular or exceeds the 4 MiB snapshot limit.');
    return await file.readFile();
  } finally {
    await file.close();
  }
}
async function gitFiles(root) {
  const result = await exec('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', '.'], {
    cwd: root,
    timeout: 5000,
    maxBuffer: 2 * 1024 * 1024
  });
  return [...new Set(result.stdout.split('\0').filter(path => path && !sensitive(path)))];
}

/** @param {string} directory @param {string[]} [sources] @param {{goal?:boolean, adopted?:boolean}} [options] */
export async function beginArtifacts(directory, sources = [], { goal = false, adopted = false } = {}) {
  const root = await realpath(directory);
  const baseline = { root, files: new Map(), known: new Set(), git: false, warnings: [] };
  let names;
  // Managed copies need a complete baseline even outside Git. Never trust a
  // worker event stream as the inventory of changes made by shell commands.
  if (goal || adopted) {
    // Hash and retain the same bounded input bytes, eliminating a second
    // read of every file. Only changed files become saved artifacts.
    const snapshot = await scanFolder(root, { goal: true, capture: baseline.files });
    return { ...baseline, known: new Set(Object.keys(snapshot)), snapshot, adopted };
  }
  try {
    names = await gitFiles(root);
    baseline.git = true;
  } catch {
    // Take the actual pre-run bytes in this copy, including changes from
    // earlier attempts. A partial source list is never a full regression baseline.
    names = [...new Set(sources)].filter(path => !sensitive(path));
    baseline.warnings.push(
      names.length
        ? 'No Git baseline was available. Only configured source files can have before-run diffs.'
        : 'No Git baseline was available. Reported files can be saved, but their earlier contents cannot be reconstructed.'
    );
    if (!names.length) return baseline;
  }
  baseline.known = new Set(names);
  let total = 0;
  for (const path of names) {
    if (total >= BASELINE_LIMIT || baseline.files.size >= 2000) {
      baseline.warnings.push('The baseline size or file-count limit was reached; some file diffs may be unavailable.');
      break;
    }
    try {
      if (!baseline.git) {
        const full = resolve(root, path);
        if (
          relative(root, full) !== path ||
          isAbsolute(path) ||
          path.startsWith('..') ||
          (await realpath(full)) !== full ||
          !(await lstat(full)).isFile()
        )
          continue;
      }
      const bytes = await readProjectFile(root, path);
      total += bytes.length;
      baseline.files.set(path, bytes);
    } catch (error) {
      if (baseline.git && error.code === 'ENOENT') baseline.files.set(path, null);
    }
  }
  return baseline;
}

export async function finishArtifacts(
  baseline,
  events,
  outputDirectory,
  signal,
  { regression = false, focusedPaths = [] } = {}
) {
  const testChanges = [];
  let incompleteCapture = false;
  const regressionBaseline = { files: [], complete: baseline.warnings.length === 0 };
  const artifacts = [],
    warnings = [...baseline.warnings];
  const reported = new Set();
  for (const event of events) {
    if (event.type !== 'file_change') continue;
    let changes = event.changes;
    if (!changes) {
      try {
        changes = JSON.parse(event.text);
      } catch {
        continue;
      }
    }
    if (Array.isArray(changes))
      for (const change of changes) if (typeof change?.path === 'string') reported.add(change.path);
  }
  const final = baseline.snapshot ? await scanFolder(baseline.root, { goal: true }) : null;
  const changed = final
    ? [...new Set([...Object.keys(final), ...Object.keys(baseline.snapshot)])].filter(path => {
        const before = baseline.snapshot[path],
          after = final[path];
        return before?.sha256 !== after?.sha256 || before?.mode !== after?.mode;
      })
    : null;
  // Fail before generating potentially thousands of partial artifacts. A
  // complete goal run must retain at least one piece of evidence per change.
  if (
    changed &&
    (changed.length > CAPTURE_FILES ||
      changed.some(path => final[path]?.size > FILE_LIMIT) ||
      changed.reduce((total, path) => total + (final[path]?.size ?? 0), 0) > CAPTURE_LIMIT)
  )
    throw fail('The worker change cannot be captured in full.', 409);
  const candidates = new Set([...(changed ?? baseline.files.keys()), ...reported, ...focusedPaths.slice(0, 100)]);
  if (baseline.git) {
    try {
      for (const path of await gitFiles(baseline.root)) if (!baseline.known.has(path)) candidates.add(path);
    } catch {
      warnings.push('Could not inspect the final Git file list.');
    }
  }
  let total = 0;
  const save = async (path, bytes, kind) => {
    if (total + bytes.length > CAPTURE_LIMIT || artifacts.length >= CAPTURE_FILES) {
      incompleteCapture = true;
      warnings.push(`${path}: run snapshot limit reached.`);
      return;
    }
    const id = randomUUID();
    await mkdir(join(outputDirectory, 'artifacts'), { recursive: true, mode: 0o700 });
    await writeFile(join(outputDirectory, 'artifacts', `${id}.bin`), bytes, { flag: 'wx', mode: 0o600 });
    const extension = extname(path).toLowerCase();
    const imageMime = {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.webp': 'image/webp',
      '.gif': 'image/gif'
    }[extension];
    artifacts.push({
      id,
      path,
      filename: kind === 'diff' ? `${basename(path)}.diff` : basename(path),
      kind,
      media: kind === 'diff' || isText(bytes) ? 'text' : imageMime ? 'image' : 'download',
      mime: imageMime || 'application/octet-stream',
      bytes: bytes.length,
      sha256: hash(bytes)
    });
    total += bytes.length;
  };
  const seenPaths = new Set();
  for (const raw of candidates) {
    if (signal?.aborted) throw new Error('Artifact capture cancelled.');
    const path = relative(baseline.root, resolve(baseline.root, raw));
    if (!path || path.length > 2000 || path.startsWith('..') || isAbsolute(path) || sensitive(path)) {
      if (reported.has(raw))
        warnings.push(
          'A reported path was excluded because it was outside the project, too long, or contained sensitive configuration.'
        );
      continue;
    }
    if (seenPaths.has(path)) continue;
    seenPaths.add(path);
    if (changed && !focusedPaths.includes(path) && !changed.includes(path)) continue;
    const before = baseline.files.get(path);
    let after;
    try {
      after = await readProjectFile(baseline.root, path);
    } catch (error) {
      if (error.code !== 'ENOENT') {
        if (reported.has(raw)) warnings.push(`${path}: ${error.message}`);
        continue;
      }
    }
    // A prior attempt's focused test stays blocked until removed, even when this
    // attempt leaves the file unchanged. Retries cannot adopt it as a new baseline.
    if (after && focusedPaths.includes(path)) testChanges.push({ path, after });
    if (before && after && before.equals(after) && (!final || final[path]?.mode === baseline.snapshot[path]?.mode))
      continue;
    if (!before && !after) continue;
    testChanges.push({ path, before, after });
    // A name not present in the complete initial Git list is new only if Git does not ignore it.
    let knownNew =
      (baseline.files.has(path) && before === null) ||
      (baseline.adopted && final && Object.hasOwn(final, path) && !baseline.known.has(path));
    if (!before && baseline.git && !baseline.known.has(path)) {
      try {
        await exec('git', ['check-ignore', '-q', '--', path], { cwd: baseline.root, timeout: 3000 });
      } catch (error) {
        knownNew = error.code === 1;
      }
    }
    if (after) await save(path, after, 'file');
    if (regression && !isTestFile(path)) {
      if (before) {
        const index = artifacts.length;
        await save(path, before, 'baseline');
        const artifact = artifacts[index];
        if (artifact) regressionBaseline.files.push({ path, artifactId: artifact.id });
        else regressionBaseline.complete = false;
      } else if (knownNew) regressionBaseline.files.push({ path, artifactId: null });
      else regressionBaseline.complete = false;
    }
    if (
      (before || knownNew) &&
      (!before || isText(before)) &&
      (!after || isText(after)) &&
      (before?.length ?? 0) + (after?.length ?? 0) <= 1024 * 1024
    ) {
      const temporary = await mkdtemp(join(tmpdir(), 'peyton-diff-'));
      try {
        await writeFile(join(temporary, 'before'), before ?? Buffer.alloc(0), { mode: 0o600 });
        await writeFile(join(temporary, 'after'), after ?? Buffer.alloc(0), { mode: 0o600 });
        let diff = '';
        try {
          diff = (
            await exec(
              'diff',
              [
                '-u',
                '--label',
                `a/${path}`,
                '--label',
                `b/${path}`,
                join(temporary, 'before'),
                join(temporary, 'after')
              ],
              { timeout: 5000, maxBuffer: 2 * 1024 * 1024 }
            )
          ).stdout;
        } catch (error) {
          if (error.code === 1) diff = error.stdout;
          else warnings.push(`${path}: unified diff unavailable.`);
        }
        if (diff) await save(path, Buffer.from(diff), 'diff');
      } finally {
        await rm(temporary, { recursive: true, force: true });
      }
    } else if (reported.has(raw) && !before && !knownNew)
      warnings.push(`${path}: saved current output; no trustworthy before-run contents were available for a diff.`);
  }
  let goalChange, adoptedChange;
  if (final) {
    const complete = changed.every(path =>
      Object.hasOwn(final, path)
        ? artifacts.some(a => a.kind === 'file' && a.path === path && a.sha256 === final[path].sha256)
        : artifacts.some(a => a.kind === 'diff' && a.path === path)
    );
    if (!complete) {
      await Promise.all(artifacts.map(a => rm(join(outputDirectory, 'artifacts', a.id + '.bin'), { force: true })));
      throw fail('The worker change cannot be captured in full.', 409);
    }
    const change = { paths: changed, before: treeFingerprint(baseline.snapshot), after: treeFingerprint(final) };
    if (baseline.adopted) {
      // Retain every event. Only npm housekeeping absent from BOTH complete inventories
      // can be distinguished from an uncollected edit at review time.
      const transient = [...reported].filter(raw => {
        const path = raw.startsWith(baseline.root + '/')
          ? raw.slice(baseline.root.length + 1)
          : raw.replace(/^\.\//, '');
        return (
          /^\.npm-cache\/(?:_update-notifier-last-checked|_logs\/\d{4}-\d\d-\d\dT\d\d_\d\d_\d\d_\d{3}Z-debug-\d+\.log)$/.test(
            path
          ) &&
          !Object.hasOwn(baseline.snapshot, path) &&
          !Object.hasOwn(final, path)
        );
      });
      adoptedChange = { ...change, transient };
    } else goalChange = change;
  }
  return {
    ...(goalChange ? { goalChange } : {}),
    ...(adoptedChange ? { adoptedChange } : {}),
    artifacts,
    ...(incompleteCapture ||
    testChanges.some(
      c => !artifacts.some(a => a.path === c.path && (a.kind === 'diff' || (a.kind === 'file' && a.media === 'text')))
    )
      ? { incompleteCapture: true }
      : {}),
    artifactWarnings: [...new Set(warnings)].slice(0, 40),
    testIntegrity: assessTestChanges(testChanges),
    ...(regression ? { regressionBaseline } : {})
  };
}

export async function readArtifact(dataDir, run, artifactId) {
  if (!UUID.test(run.id) || !UUID.test(artifactId)) throw fail('Invalid artifact ID.');
  const artifact = run.artifacts?.find(artifact => artifact.id === artifactId);
  if (!artifact) throw fail('Saved artifact not found.', 404);
  const directory = await realpath(dataDir);
  const root = await realpath(join(directory, 'runs'));
  if (root !== join(directory, 'runs')) throw fail('Run storage must not be a symbolic link.', 403);
  const path = join(root, run.id, 'artifacts', `${artifactId}.bin`);
  const actual = await realpath(path).catch(() => {
    throw fail('Saved artifact file is missing.', 404);
  });
  if (actual !== path || !(await lstat(path)).isFile()) throw fail('Saved artifact must be a regular file.', 403);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  let bytes;
  try {
    if ((await file.stat()).size > FILE_LIMIT) throw fail('Saved artifact is too large to read.');
    bytes = await file.readFile();
  } finally {
    await file.close();
  }
  if (hash(bytes) !== artifact.sha256)
    throw fail('Saved artifact changed after capture. Its integrity check failed.', 409);
  return { artifact, bytes };
}
