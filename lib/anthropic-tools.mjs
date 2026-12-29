import { randomUUID } from 'node:crypto';
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  unlink,
  writeFile
} from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual, stripVTControlCharacters } from 'node:util';
import { unsafeProjectFolder } from './folder-access.mjs';
import { transferText } from './goal-worker-tree.mjs';
import { collectSource, program, sourceFile, feedbackStepsPath } from './source-repository.mjs';
import { assessTestChanges, goalTestSignal, isTestFile } from './test-integrity.mjs';
import { goalTestProfile, heldCommand } from './verification.mjs';

const maxFile = 256 * 1024;
const page = 12000;
const string = { type: 'string' };
const offset = { type: 'integer', minimum: 0 };
const spec = (name, description, properties, required = Object.keys(properties)) => ({
  name,
  description,
  input_schema: { type: 'object', properties, required, additionalProperties: false }
});
const blocked = () => Error('Claude source is unsafe, excluded or changed. No further edits are allowed.');
const safePath = path =>
  typeof path === 'string' &&
  path.length <= 240 &&
  sourceFile(path) &&
  transferText(path) &&
  path.split('/').length <= 24 &&
  path
    .split('/')
    .every(
      part =>
        /^[a-zA-Z0-9_][a-zA-Z0-9_ .-]*$/.test(part) &&
        !/[ .]$/.test(part) &&
        !/\.(?:app|bundle|framework|xcarchive)$/i.test(part) &&
        !/^(?:peyton\.test-profile\.json|node_modules|build|dist|DerivedData|private|oauth|secrets?|passwords?|credentials?|auth|access_tokens?|tokens?|id_rsa|id_ed25519)(?:[._-].*)?$/i.test(
          part
        )
    );

const runners = ['node', 'python'];
// Also protect discovery names that are not in the cross-language classifier.
const discoveredTest = path =>
  isTestFile(path) || /(?:^|\/)(?:test.*\.py|test(?:[-_.].*)?\.[cm]?[jt]s|.*[-_]test\.[cm]?[jt]s)$/i.test(path);

// No argv, working directory or environment comes from the model. Recognise
// existing suite profiles, but always run Peyton's isolated discovery command.
function permittedSuites(run) {
  const profile = run.context?.project?.testProfile;
  if (profile?.enabled === false || (profile?.ticketIds?.length && !profile.ticketIds.includes(run.ticketId)))
    return [];
  if (!profile?.commands?.length) return runners;
  return runners.filter(runtime =>
    profile.commands.some(
      ({ kind, argv }) =>
        kind === 'test' &&
        (isDeepStrictEqual(argv, goalTestProfile(runtime).commands[0].argv) ||
          (runtime === 'node'
            ? isDeepStrictEqual(argv, ['node', '--test'])
            : /^(?:\/usr\/bin\/)?python3 (?:-B )?-m unittest(?: -v)?$/.test(argv.join(' '))))
    )
  );
}

async function current(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

// collectSource filters existing names. For proposed additions evaluate Git's
// ignore rules against the same work tree without trusting its Git config.
async function checkAdditions(directory, paths) {
  if (!paths.length) return;
  const temp = await mkdtemp(join(tmpdir(), 'peyton-claude-ignore-'));
  try {
    await program('/usr/bin/git', ['init', '--template=', '.'], temp);
    const ignored = await program(
      '/usr/bin/git',
      ['--git-dir=' + join(temp, '.git'), '--work-tree=' + directory, 'check-ignore', '--no-index', '--', ...paths],
      directory
    ).catch(error => {
      if (error.code === 1) return '';
      throw blocked();
    });
    if (ignored) throw blocked();
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

// Never follow an untracked symlink, including at a previously absent
// ancestor. An excluded or ignored existing file cannot become a new file.
async function targetFor(root, path, prior, created = undefined) {
  let parent = root;
  if ((await realpath(parent)) !== parent) throw blocked();
  for (const name of path.split('/').slice(0, -1)) {
    parent = join(parent, name);
    const info = await current(parent);
    if (!info) {
      if (prior) throw blocked();
      if (!created) return;
      await mkdir(parent, { mode: 0o700 });
      created.push(parent);
    } else if (!info.isDirectory()) throw blocked();
    if ((await realpath(parent)) !== parent) throw blocked();
  }
  const file = join(root, path);
  const info = await current(file);
  if (
    prior
      ? !info?.isFile() ||
        info.nlink !== 1 ||
        info.mode & 0o7000 ||
        (await realpath(file)) !== file ||
        info.size !== prior.bytes.length ||
        !(await readFile(file)).equals(prior.bytes)
      : info
  )
    throw blocked();
  return { file, mode: info ? info.mode & 0o777 : 0o600 };
}

async function stage(file, bytes, mode) {
  const temp = join(dirname(file), '.peyton-' + randomUUID() + '.tmp');
  const handle = await open(temp, 'wx', 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.chmod(mode);
    return temp;
  } catch (error) {
    await unlink(temp);
    throw error;
  } finally {
    await handle.close();
  }
}

// Only individual verified files can be promoted. Replacing the whole folder
// here would destroy ignored inputs, dependency directories and Git metadata.
async function promote(root, original, changes, guard, complete) {
  const done = [],
    created = [];
  try {
    guard();
    for (const [path, bytes] of changes) {
      const prior = original.get(path);
      const { file, mode } = await targetFor(root, path, prior, created);
      const temp = await stage(file, bytes, mode);
      try {
        const last = await targetFor(root, path, prior);
        if (!last || last.mode !== mode) throw blocked();
        guard();
        if (prior) await rename(temp, file);
        else await link(temp, file); // exclusive creation
        done.push({ path, bytes, mode, prior, file });
      } finally {
        await rm(temp, { force: true });
      }
    }
    await complete();
  } catch (error) {
    // Restore only files still holding our candidate. Never overwrite a
    // concurrent editor's changes during recovery.
    let conflict = false;
    for (const { path, bytes, mode, prior, file } of done.reverse()) {
      try {
        const installed = await targetFor(root, path, { bytes });
        if (installed.mode !== mode) throw blocked();
        if (prior) {
          const temp = await stage(file, prior.bytes, mode);
          try {
            if ((await targetFor(root, path, { bytes })).mode !== mode) throw blocked();
            await rename(temp, file);
          } finally {
            await rm(temp, { force: true });
          }
        } else await unlink(file);
      } catch {
        conflict = true;
      }
    }
    for (const folder of created.reverse()) await rmdir(folder).catch(() => {});
    if (conflict) throw Error('The project changed during rollback. Inspect the partial edits.');
    throw error;
  }
}

// The working copy is a private in-memory overlay of the screened source.
// Tests get a separate read-only checkout. No test-generated bytes are imported.
export async function createAnthropicTools({ directory, dataDir = null, run, signal, onEvent }) {
  if (
    run.type !== 'execute' ||
    run.allowEdits !== true ||
    run.fileAccess?.allowEdits === false ||
    (run.fileAccess?.mode && run.fileAccess.mode !== 'read-write') ||
    !directory ||
    (run.fileAccess?.path && run.fileAccess.path !== directory) ||
    unsafeProjectFolder(directory, { home: homedir() })
  )
    throw blocked();
  signal.throwIfAborted();
  const feedbackSteps = run.context?.project?.privateApp === true && !!run.context?.ticket?.objectiveJourney;
  const snapshot = root => collectSource(root, dataDir, { hostedTestInputs: true, feedbackSteps });
  const baseline = await snapshot(directory);
  const suites = permittedSuites(run);
  if (!suites.length) throw Error('Claude coding requires a supported Node or Python test suite.');
  const source = new Map();
  // Only Peyton-created private apps can author their first declarative
  // journey. Adopted fixtures and the storage contract remain host-only.
  const editable = path =>
    safePath(path) ||
    (feedbackSteps && path === feedbackStepsPath) ||
    (path === 'peyton.browser.json' &&
      run.context?.project?.privateApp === true &&
      run.context?.ticket?.objectiveJourney === 'generate' &&
      (!baseline.files.has(path) || run.context.ticket.workCopy?.generatedJourney === true));
  for (const [path, file] of baseline.files) {
    // Only the isolated test runner gets the hosted project fixtures.
    // Neither file is accessible through the source editing tools.
    if (!editable(path) && path !== 'peyton.browser.json' && path !== 'web/peyton.records.json') {
      if (discoveredTest(path)) throw blocked();
      continue;
    }
    if (!transferText(file.bytes.toString())) throw blocked();
    source.set(path, file.bytes);
  }
  const overlay = new Map();
  // Passing a different suite cannot hide a failing project suite. A saved
  // profile selects the required runtimes, otherwise use discovered tests.
  const passed = new Map();
  const required = () => {
    if (run.context?.project?.testProfile?.commands?.length) return suites;
    const paths = [...source.keys()].filter(discoveredTest);
    return suites.filter(runtime =>
      paths.some(path => (runtime === 'python' ? /(?:^|\/)test[^/]*\.py$/i.test(path) : /\.[cm]?[jt]s$/i.test(path)))
    );
  };
  const pending = () => required().filter(runtime => !passed.has(runtime));
  const verified = () => passed.size > 0 && !pending().length;
  let closed = false;
  const ensureOpen = () => {
    signal.throwIfAborted();
    if (closed) throw blocked();
  };
  const tools = [
    spec('list_files', 'List screened source paths. Supply nextOffset to continue.', { offset }, []),
    spec('read_file', 'Read a source file by relative path. Supply nextOffset to continue.', { path: string, offset }, [
      'path'
    ]),
    spec(
      'write_file',
      'Stage a complete source file. Existing tests can only be extended. Run tests after the last edit.',
      { path: string, content: string }
    ),
    spec('replace_text', 'Replace exactly one literal match in a staged file.', {
      path: string,
      old_text: string,
      new_text: string
    }),
    spec(
      'run_tests',
      'Run the selected isolated suite on staged source. After the last edit, run each pending runtime until all pass. Report command and exitCode exactly.',
      { runtime: { type: 'string', enum: suites } }
    )
  ];

  async function check(runtime) {
    passed.delete(runtime);
    const scratch = await realpath(await mkdtemp(join(tmpdir(), 'peyton-claude-')));
    const root = join(scratch, 'source'),
      output = join(scratch, 'output');
    try {
      await mkdir(root, { mode: 0o700 });
      for (const [path, bytes] of source) {
        ensureOpen();
        const file = join(root, path);
        await mkdir(dirname(file), { recursive: true, mode: 0o700 });
        await writeFile(file, bytes, { flag: 'wx', mode: baseline.files.get(path)?.mode ?? 0o600 });
      }
      const candidate = await snapshot(root);
      if (candidate.files.size !== source.size) throw blocked();
      for (const [path, bytes] of source) if (!candidate.files.get(path)?.bytes.equals(bytes)) throw blocked();
      ensureOpen();
      const { argv } = goalTestProfile(runtime).commands[0];
      const command = runtime === 'node' ? 'node --test' : 'python3 -I -B -S -m unittest discover -s . -p test*.py';
      const result = await heldCommand(argv, { root, output, signal, timeoutSeconds: 40, goal: true, readOnly: true });
      ensureOpen();
      const tests = goalTestSignal(result.runnerLog, runtime);
      const exitCode = result.exitCode;
      const success = result.passed && tests.status === 'observed';
      if (success) passed.set(runtime, command);
      onEvent({
        type: 'command_execution',
        text: command,
        command,
        exitCode,
        status: success ? 'completed' : 'failed'
      });
      const log = stripVTControlCharacters(result.log).replaceAll(scratch, '.').replaceAll(process.execPath, 'node');
      const detail =
        transferText(log) && !/\/(?:Users|home)\/|\bBearer\s+\S+/i.test(log) ? log.slice(-5000) : 'Output withheld.';
      return JSON.stringify({
        command,
        exitCode,
        passed: success,
        pending: pending(),
        tests: tests.count,
        log: detail
      });
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }

  async function invoke(name, input) {
    ensureOpen();
    const schema = tools.find(t => t.name === name)?.input_schema;
    if (
      !schema ||
      !input ||
      typeof input !== 'object' ||
      Array.isArray(input) ||
      Object.keys(input).some(k => !Object.hasOwn(schema.properties, k)) ||
      schema.required.some(k => !Object.hasOwn(input, k))
    )
      return 'Invalid tool arguments.';
    if (name === 'run_tests')
      return suites.includes(input.runtime) ? check(input.runtime) : 'Unsupported test runtime.';
    const { path, offset = 0 } = input;
    if (!Number.isSafeInteger(offset) || offset < 0) return 'Invalid offset.';
    if (name === 'list_files') {
      const paths = [...source.keys()].filter(editable).sort();
      const end = offset + 40;
      return JSON.stringify({ paths: paths.slice(offset, end), nextOffset: end < paths.length ? end : null });
    }
    if (!editable(path)) {
      // Goal workers can know these host contracts by name from the brief.
      // Decline a read without disclosing even whether the file exists.
      if (
        name === 'read_file' &&
        run.context?.ticket?.objectiveId &&
        (path === 'peyton.browser.json' || path === 'web/peyton.records.json')
      )
        return 'Host-managed fixture. Leave it unchanged. Continue with the screened files from list_files and run_tests.';
      throw blocked();
    }
    const previous = source.get(path)?.toString();
    if (name === 'read_file') {
      if (previous === undefined) return 'File unavailable.';
      const end = offset + page;
      return JSON.stringify({ content: previous.slice(offset, end), nextOffset: end < previous.length ? end : null });
    }
    let content = input.content;
    if (name === 'replace_text') {
      const { old_text: old, new_text: replacement } = input;
      if (!old || typeof old !== 'string' || typeof replacement !== 'string') return 'Invalid replacement.';
      const index = previous?.indexOf(old) ?? -1;
      if (index === -1 || index !== previous.lastIndexOf(old))
        return 'Expected one exact match. Read the file and retry.';
      content = previous.slice(0, index) + replacement + previous.slice(index + old.length);
    }
    if (!transferText(content) || Buffer.byteLength(content) > maxFile) throw blocked();
    const prior = baseline.files.get(path);
    if (!prior) {
      await targetFor(directory, path, null);
      await checkAdditions(directory, [path]);
      ensureOpen();
    }
    if (prior && discoveredTest(path) && !content.startsWith(prior.bytes.toString()))
      return 'Keep existing tests unchanged. Append coverage or add a new test file.';
    const bytes = Buffer.from(content);
    if (assessTestChanges([{ path, before: prior?.bytes, after: bytes }]).findings.length)
      return 'Keep assertions active and run the complete suite.';
    if (content === previous) return 'Unchanged.';
    if (prior?.bytes.equals(bytes)) overlay.delete(path);
    else overlay.set(path, bytes);
    source.set(path, bytes);
    passed.clear();
    return 'Staged ' + path + '. Run tests after the final edit.';
  }

  async function publish() {
    ensureOpen();
    if (!verified() || !overlay.size) throw Error('A nonempty passing suite is required on the final Claude edits.');
    if ((await snapshot(directory)).hash !== baseline.hash) throw blocked();
    await checkAdditions(
      directory,
      [...overlay.keys()].filter(path => !baseline.files.has(path))
    );
    await promote(directory, baseline.files, overlay, ensureOpen, async () => {
      const current = await snapshot(directory);
      const expected = new Set([...baseline.files.keys(), ...overlay.keys()]);
      if (current.files.size !== expected.size) throw blocked();
      for (const path of expected) {
        const file = current.files.get(path),
          prior = baseline.files.get(path);
        if (!file || file.mode !== (prior?.mode ?? 0o644) || !file.bytes.equals(overlay.get(path) ?? prior.bytes))
          throw blocked();
      }
      ensureOpen();
      onEvent({
        type: 'file_change',
        status: 'completed',
        text: 'Applied verified Claude edits.',
        changes: [...overlay.keys()].map(path => ({ path, kind: baseline.files.has(path) ? 'update' : 'add' }))
      });
      ensureOpen();
      closed = true;
    });
  }

  // Never allow a second tool invocation to edit an in-flight test snapshot
  // or invalidate a revision while it is being applied.
  let busy = false;
  async function exclusive(operation) {
    if (busy) throw blocked();
    busy = true;
    try {
      return await operation();
    } finally {
      busy = false;
    }
  }
  return {
    tools,
    invoke: (name, input) => exclusive(() => invoke(name, input)),
    publish: () => exclusive(publish),
    verified,
    passingCommands: () => [...passed.values()],
    changes: () => [...overlay.keys()],
    async close() {
      closed = true;
      source.clear();
      overlay.clear();
    }
  };
}
