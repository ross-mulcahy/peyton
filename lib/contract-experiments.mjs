import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { materialize } from './source-control.mjs';
import { collectSource, repository } from './source-repository.mjs';
import { runVerification } from './verification.mjs';
import { supportsReplay } from './assertion-recovery.mjs';
import { witness, publicField } from './contract-probe.mjs';
import { fail } from './store.mjs';

import { isTestFile } from './test-integrity.mjs';

const hold = () => fail('The experiments did not establish a safe correction. Original checkpoint preserved.', 409);
const digest = text => createHash('sha256').update(text).digest('hex');
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Restore one missing field in an existing projection. The other keys
// must match exactly. Never paste code or actual row data from a test.
export function extendProjection(text, { key, fields }, requirements) {
  if (
    !publicField(key) ||
    fields.includes(key) ||
    !String(requirements)
      .toLowerCase()
      .split(/[^a-z0-9_]+/)
      .includes(key.toLowerCase())
  )
    throw hold();
  const matches = [...text.matchAll(/^( +\w+\s*=\s*[([])(['"]\w+['"](?:,\s*['"]\w+['"])*)([)\]])[ \t]*$/gm)].filter(m =>
    same(
      m[2]
        .split(',')
        .map(s => s.trim().slice(1, -1))
        .sort(),
      fields
    )
  );
  if (matches.length !== 1) throw hold();
  const [m] = matches,
    at = m.index + m[1].length + m[2].length;
  return text.slice(0, at) + ', ' + m[2][0] + key + m[2][0] + text.slice(at);
}

// The only editable test span is the expectation in the one residual
// equality. Carry the entire old expected row forward. No modifications
// to the actual operand, setup, protected assertions or comparison method.
export function extendExpectation(text, conflict, { key, expected }) {
  const lines = text.split('\n'),
    index = conflict.line - 1;
  const match = lines[index]?.match(/^( +self\.assertEqual\(\w+,\s*)(\w+)(\)\s*)$/);
  if (
    !match ||
    conflict.protectedLines.includes(conflict.line) ||
    !publicField(key) ||
    !/^\d{1,8}$/.test(String(expected)) ||
    !(typeof expected === 'string' || Number.isSafeInteger(expected))
  )
    throw hold();
  const prefix = lines.slice(0, index).join('\n');
  if ([...prefix.matchAll(/^ +def (test_\w+)\(/gm)].at(-1)?.[1] !== conflict.test) throw hold();
  lines[index] =
    match[1] +
    '[{**row, ' +
    JSON.stringify(key) +
    ': ' +
    JSON.stringify(expected) +
    '} for row in ' +
    match[2] +
    ']' +
    match[3];
  return lines.join('\n');
}

async function disposable(repo, sha, edits, guard, fn) {
  guard();
  const root = await realpath(await mkdtemp(join(tmpdir(), 'peyton-contract-')));
  try {
    await materialize(repo, sha, root);
    for (const [path, text] of edits) await writeFile(join(root, path), text, { flag: 'w' });
    guard();
    const result = await fn(root);
    guard();
    return result;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

// Stage only host-constructed bytes. Failures before promotion discard
// the exports. Roll back a partial promotion without overwriting later edits.
export async function publishContract(directory, dataDir, snapshot, edits, guard) {
  const staged = [],
    done = [];
  try {
    for (const [path, text] of edits) {
      const old = snapshot.files.get(path);
      const target = join(directory, path);
      if (!old || !target.startsWith(directory + '/') || (await realpath(target)) !== target) throw hold();
      const temp = join(dirname(target), '.peyton-' + randomUUID() + '.tmp');
      await writeFile(temp, text, { flag: 'wx', mode: 0o600 });
      staged.push({ temp, path, target, old, hash: digest(text) });
      await chmod(temp, old.mode);
    }
    if ((await collectSource(directory, dataDir)).hash !== snapshot.hash) throw hold();
    for (const entry of staged) {
      guard();
      await rename(entry.temp, entry.target);
      done.push(entry);
    }
    const final = await collectSource(directory, dataDir);
    if (
      final.files.size !== snapshot.files.size ||
      [...snapshot.files].some(([path, old]) => {
        const fresh = final.files.get(path);
        return fresh?.mode !== old.mode || fresh.hash !== (done.find(e => e.path === path)?.hash ?? old.hash);
      })
    )
      throw hold();
    guard();
  } catch (error) {
    for (const e of done.reverse()) {
      if ((await collectSource(directory, dataDir)).files.get(e.path)?.hash !== e.hash) continue;
      await writeFile(e.temp, e.old.bytes, { flag: 'wx', mode: e.old.mode });
      await rename(e.temp, e.target);
    }
    throw error;
  } finally {
    for (const entry of staged) await rm(entry.temp, { force: true });
  }
}

export async function compareContracts({ dataDir, run, snapshot, signal, guard, record }) {
  const failure = run.unitBudget.failure;
  const conflict = failure.conflict;
  const { source, file, parent, protectedLines, test } = conflict;
  const { project, ticket } = run.context;
  const profile = project.testProfile,
    sha = run.unit.sha;
  const repo = await repository(dataDir, run.projectId);
  if (
    !project.localWorkers ||
    !run.allowEdits ||
    !profile.sources.includes(source) ||
    !/^test_\w+$/.test(test) ||
    !failure.tests.every(id => /^test_\w+$/.test(id)) ||
    !snapshot.files.has(source) ||
    isTestFile(source) ||
    !snapshot.files.has(file) ||
    run.unit.frozenTests?.[file] !== snapshot.files.get(file).hash ||
    !supportsReplay(profile, { name: failure.name, site: conflict }) ||
    ![parent, sha].every(id => /^[a-f0-9]{40}$/.test(id)) ||
    (await repo.git('rev-parse', sha + '^')) !== parent ||
    (await repo.git('diff', '--no-renames', '--name-only', parent, sha, '--')) !== source ||
    (await repo.tree(snapshot)) !== (await repo.git('rev-parse', sha + '^{tree}'))
  )
    throw hold();
  const commands = profile.commands.filter(c => c.kind === 'test' && c.name === failure.name);
  if (commands.length !== 1) throw hold();
  const [command] = commands;
  const execute = (ref, changes, fn) => disposable(repo, ref, changes, guard, fn);
  const fact = await execute(sha, [], root => witness(root, 'missing', file, failure.tests, signal));
  const sourceText = extendProjection(snapshot.files.get(source).bytes.toString('utf8'), fact, ticket.requirements);
  const edits = new Map([[source, sourceText]]);
  const receipt = {
    sha,
    field: fact.key,
    protectedLines,
    residual: conflict.line,
    witnesses: failure.tests,
    attempts: [],
    selected: ''
  };
  const suite = async strategy => {
    const report = await execute(sha, edits, async root => {
      const before = await collectSource(root, dataDir);
      const result = await runVerification({
        project: {
          path: root,
          testProfile: {
            version: 1,
            autoVerify: true,
            completePhaseOnPass: true,
            sources: [source, file],
            commands: [command]
          }
        },
        outputDirectory: join(root, '.peyton-test-output', 'contract'),
        signal,
        onEvent: () => {},
        workspace: dataDir
      });
      for (const path of before.files.keys()) {
        if ((await realpath(join(root, path))) !== join(root, path)) throw hold();
      }
      const after = await collectSource(root, dataDir);
      if ([...before.files].some(([path, entry]) => entry.hash !== after.files.get(path)?.hash)) throw hold();
      return result.report;
    });
    const check = report.checks[0],
      count = check?.tests?.count;
    receipt.attempts.push({ strategy, passed: report.passed, count, failures: check?.failure?.failures ?? 0 });
    record(receipt);
    if (report.checks.length !== 1 || check?.tests?.status !== 'observed' || count !== failure.observed) throw hold();
    if (report.passed) {
      receipt.selected = strategy;
      return true;
    }
    if (
      check.failure?.failures !== 1 ||
      check.failure.errors !== 0 ||
      !same(check.failure.tests, [test]) ||
      !check.failure.locations.includes(file + ':' + conflict.line)
    )
      throw hold();
    return false;
  };
  if (!(await suite('restore-field'))) {
    const residual = await execute(sha, edits, root => witness(root, 'residual', file, [test], signal));
    if (!same(residual.lines, [conflict.line]) || residual.key !== fact.key || residual.expected !== fact.expected)
      throw hold();
    const corrected = extendExpectation(snapshot.files.get(file).bytes.toString('utf8'), conflict, fact);
    receipt.testHash = digest(corrected);
    edits.set(file, corrected);
    const negative = await execute(parent, [[file, corrected]], root =>
      witness(root, 'negative', file, [test], signal)
    );
    if (
      !same(
        negative.lines.filter(n => n !== conflict.line),
        [...protectedLines].sort((a, b) => a - b)
      )
    )
      throw hold();
    receipt.negativeControl = true;
    if (!(await suite('restore-field-and-expectation'))) throw hold();
  }
  record(receipt);
  return { receipt, edits };
}
