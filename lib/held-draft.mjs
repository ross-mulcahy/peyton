import { cp, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { loadDraft, replayDraft } from './conflict-draft.mjs';
import { compose } from './integration.mjs';
import { scanFolder } from './ticket-workspace.mjs';
import { heldCommand, testProfile } from './verification.mjs';

// The owner opts in to a subset of the existing profile, never a command
// supplied by a ticket, draft, model or mission request.
export function heldTests(project, ids) {
  const profile = testProfile(project.testProfile);
  if (
    project.testProfile?.enabled !== true ||
    !profile?.enabled ||
    (profile.ticketIds?.length && ids.some(id => !profile.ticketIds.includes(id)))
  )
    return;
  const tests = profile.commands.filter(c => c.kind === 'test');
  if (!tests.length || tests.length > 4) return;
  const checks = [];
  for (const test of tests) {
    const [python, flag, ...args] = test.argv;
    if (python !== '/usr/bin/python3' || flag !== '-B') return;
    const suite =
      args[0] === '-m' && args[1] === 'unittest' && (args.length === 2 || (args.length === 3 && args[2] === '-v'));
    if (!suite && !(args.length === 2 && /^\w+\.py$/.test(args[0]) && args[1] === '--demo-smoke')) return;
    checks.push({ ...test, suite });
  }
  if (checks.filter(c => c.suite).length === 1) return checks;
}

export async function replayHeld(dataDir, held, project, entries, roots, dir, signal, dependencies, tests) {
  const saved = await loadDraft(dataDir, held.draft);
  if (
    saved.projectId !== project.id ||
    saved.runId !== held.runId ||
    saved.fingerprint !== held.fingerprint ||
    !isDeepStrictEqual(saved.dependencies ?? null, dependencies ?? null) ||
    !isDeepStrictEqual(saved.tests ?? [], tests)
  )
    throw Error('Stale draft');
  const root = join(dir, 'prior');
  await mkdir(root);
  const replay = replayDraft(saved);
  const hash = await compose(project, entries, root, { roots, signal, dependencies, repair: replay.repair });
  if (hash !== saved.fingerprint || !replay.complete()) throw Error('Draft inputs changed');
  return { saved, root };
}

// Never store command output or forward assertion text. Only a single
// failed assertion in a bound companion can select a correction.
function assertion(log, root, expectations) {
  const match = log.match(/^FAIL: (test_\w+) \([\w.]+\)$/m);
  if (!match || !/^AssertionError:/m.test(log)) return;
  const frames = log.split('\n').filter(line => line.endsWith(', in ' + match[1]));
  const test = expectations.find(p =>
    frames.some(line => line.includes('File "' + join(root, p.summary.path) + '", line '))
  );
  if (!test) return;
  const actual = log.match(/^- (.+)$/m)?.[1];
  const expected = log.match(/^\+ (.+)$/m)?.[1];
  const unexpected = [];
  if (actual && expected) {
    const stripped = actual.replace(
      /<(p|tr|div|span|td|th|table) style="(border|width|height|color|background-color):[^"<>]+">/g,
      (_, element, property) => {
        unexpected.push({ element, property });
        return '<' + element + '>';
      }
    );
    if (stripped !== expected || unexpected.length > 8) unexpected.length = 0;
  }
  return {
    source: test.summary.source,
    failedCheck: unexpected.length ? { kind: 'unexpected inline styles', unexpected } : { kind: 'assertion failure' }
  };
}

export async function checkHeld(root, checks, dir, signal, expectations, current) {
  const results = [];
  let issue;
  for (const [index, check] of checks.entries()) {
    signal.throwIfAborted();
    const copy = join(dir, 'copy' + index);
    await mkdir(dir, { recursive: true });
    await cp(root, copy, { recursive: true });
    const before = await scanFolder(copy);
    await mkdir(join(copy, 'build'), { recursive: true });
    if (signal.aborted || !(await current())) throw Error('Changed check inputs');
    const result = await heldCommand(check.argv, {
      root: copy,
      output: join(dir, 'out' + index),
      timeoutSeconds: check.timeoutSeconds,
      signal
    });
    if (signal.aborted || !(await current()) || !isDeepStrictEqual(before, await scanFolder(copy)))
      throw Error('Changed check inputs');
    const { log, exitCode, error } = result;
    const match = check.suite
      ? log.match(/(?:^|\n)Ran (\d+) tests? in [\d.]+s\s+(OK|FAILED \(failures=(\d+)\))\s*$/)
      : null;
    const count = Number(match?.[1] || 0);
    const failed = Number(match?.[3] || 0);
    const passed = result.passed && (!check.suite || (count > 0 && match[2] === 'OK'));
    results.push({ name: check.name, exitCode, passed, ...(check.suite ? { count, failed } : {}) });
    if (count > 0 && failed === 1 && exitCode === 1 && !error) issue = assertion(log, copy, expectations);
  }
  const suite = results.find(r => r.count !== undefined);
  const passed = results.every(r => r.passed);
  return {
    summary: { passed, results, count: suite.count },
    issue: results.every(r => r === suite || r.passed) ? issue : undefined
  };
}

// Narrow the model's authority to one already disputed body. Keep every
// other byte of the saved proposal, even if newer local rules are available.
export function correction(saved, issue, requests, bodies) {
  if (!issue) return;
  const candidates = bodies.filter(b => b.path === issue.source);
  if (candidates.length !== 1) return;
  const [plan] = candidates;
  const file = requests.find(f => f.path === plan.path);
  const prior = saved.files.find(f => f.path === file.path && f.key === file.key);
  if (!prior?.bodies?.some(span => isDeepStrictEqual(span, plan.span))) return;
  const edit = prior.edits.find(e => e.index === plan.span.first);
  if (!edit) return;
  const slot = { ...plan.body, previousCandidate: edit.code, failedCheck: issue.failedCheck };
  return { file: { ...file, slots: [slot] }, plan, edit };
}
