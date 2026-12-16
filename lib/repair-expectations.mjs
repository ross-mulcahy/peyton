import { basename, dirname, join } from 'node:path';
import { readFile, writeFile, realpath } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { confined } from './verification.mjs';
import { readText } from './conflict-resolution.mjs';
import { digest, safePayload } from './conflict-draft.mjs';
import { isSensitivePath } from './sensitive-paths.mjs';
import { expectationPython } from './expectation-python.mjs';

const exec = promisify(execFile);
async function inspect(data, dir, signal) {
  const text = JSON.stringify(data);
  if (Buffer.byteLength(text) > 3000000) throw Error('Test comparison too large');
  await writeFile(join(dir, 'expectations.json'), text, { mode: 0o600 });
  const result = await exec('/usr/bin/python3', ['-I', '-S', '-B', '-c', expectationPython], {
    cwd: dir,
    env: { PATH: '/usr/bin:/bin', HOME: dir },
    signal,
    timeout: 3500,
    maxBuffer: 256000
  });
  return JSON.parse(result.stdout);
}

export const testMessages = {
  coverage: 'A test was removed, skipped or lost assertions. Restore coverage before repair.',
  unverified:
    'The proposed change no longer has a verifiable lookup. Keep the tests intact and review the implementation.',
  incompatible: 'Two tests expect different results for the same literal call. Review the intended behaviour.',
  regression: 'The proposed lookup contradicts a literal test case. Fix the implementation and keep the assertion.',
  changed: 'The test inputs changed during repair. Compare the selected copies again.'
};

// Test files are read-only. Analyse the same merged bytes that compose will
// materialize, including changes introduced by a third independent ticket.
export async function planExpectations(requests, parts, entries, project, files, resolution, dir, signal) {
  const plans = [];
  for (const file of requests) {
    if (!file.path.endsWith('.py')) continue;
    const module = basename(file.path, '.py');
    if (!/^\w+$/.test(module)) continue;
    const names = new Set(
      [dirname(file.path), join(dirname(file.path), 'tests'), 'tests', 'test'].flatMap(d => [
        join(d, 'test_' + module + '.py'),
        join(d, module + '_test.py')
      ])
    );
    const relevant = entries.flatMap(({ tree, changes }) =>
      changes.filter(c => names.has(c.path)).map(c => ({ tree, c }))
    );
    const paths = [...names].filter(p => Object.hasOwn(files, p) || relevant.some(e => e.c.path === p));
    if (paths.length > 4) throw Error('Test scope too broad');
    for (const path of paths) {
      const edits = relevant.filter(e => e.c.path === path);
      const old = files[path],
        info = resolution.report.files.find(f => f.path === path);
      if (
        isSensitivePath(path) ||
        info?.drift ||
        edits.some(e => e.c.change === 'deleted' || e.c.before !== old?.sha256)
      )
        throw Error('Test drift or deletion');
      const base = old ? await readText(project.path, path, old.sha256, old.mode) : Buffer.alloc(0);
      const first = edits[0];
      const bytes =
        resolution.overrides.get(path) ??
        (first ? await readText(first.tree, path, first.c.after, first.c.mode) : base);
      if (
        !base ||
        !bytes ||
        bytes.length > 512000 ||
        base.length > 512000 ||
        (info?.sha256 && info.sha256 !== digest(bytes))
      )
        throw Error('Unverified tests');
      const inputs = {
        module,
        base: base.toString(),
        merged: bytes.toString(),
        restricted: entries.some(
          ({ ticket }) =>
            [file.left, file.right].includes(ticket.id) &&
            /\bonly\s+(?:[\w-]+\s+){0,3}(?:styles?|declarations?)\b/i.test(ticket.acceptance ?? '')
        )
      };
      const { fixed, lookups, ...summary } = await inspect(
        { ...inputs, sources: parts.get(file.path).inputs.map(b => b.toString()), slots: file.slots },
        dir,
        signal
      );
      if (fixed.some(e => !safePayload(e.code))) throw Error('Unsafe edit');
      const plan = {
        path: file.path,
        key: file.key,
        inputs: { ...inputs, lookups },
        sha256: digest(bytes),
        fixed: [],
        summary: { path, source: file.path, ...summary, lookups: lookups.length, resolved: 0 }
      };
      // Two companion suites must never independently consume the same slot.
      if (paths.length === 1 && !summary.blocked) {
        plan.fixed = fixed;
        plan.summary.resolved = fixed.length;
        file.slots = file.slots.filter(s => !fixed.some(e => e.index === s.index));
      }
      plans.push(plan);
    }
  }
  return plans;
}

// Attach only bounded feature labels from a closed vocabulary. No value,
// assertion, test name, filename or executable test content leaves the device.
export function attachExpectations(requests, plans) {
  for (const file of requests) {
    const findings = plans.filter(p => p.path === file.path).flatMap(p => p.summary.findings);
    if (!findings.length) continue;
    const slot = file.slots.find(s => s.wholeFunction) ?? file.slots[0];
    slot.testConstraints = {
      exactHtmlOmits: findings.slice(0, 8).map(f => f.fields),
      otherFixturesPreserveFormatting: true,
      restrictedStyles: findings.some(f => f.policy)
    };
  }
}

export async function verifyExpectations(root, plans, dir, signal) {
  if (!plans.length) return;
  const folder = await realpath(root);
  for (const plan of plans) {
    const tests = await readText(folder, plan.summary.path, plan.sha256);
    if (!tests) return 'changed';
    const candidate = await readFile(await confined(folder, plan.path), 'utf8');
    const result = await inspect({ ...plan.inputs, candidate }, dir, signal);
    plan.summary.findings = result.findings;
    if (result.blocked) {
      Object.assign(plan.summary, { blocked: result.blocked, lines: result.lines });
      return result.blocked;
    }
  }
}
