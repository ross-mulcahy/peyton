import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { temporaryWorkspace } from './temporary-workspace.mjs';

// Load one isolated resolver with an older Git interface. Keep the executable,
// files and real three-way comparison unchanged on the supported path.
async function resolver(reject) {
  const real = childProcess.execFile,
    execute = promisify(real);
  function wrapper(...args) {
    return real(...args);
  }
  const calls = [];
  wrapper[promisify.custom] = async (file, args, options) => {
    if (file === '/usr/bin/git' && args[0] === 'merge-file') {
      calls.push({ args, timeout: options.timeout });
      const failure = reject(args);
      if (failure) throw Object.assign(Error('Synthetic diagnostic'), failure);
    }
    return execute(file, args, options);
  };
  childProcess.execFile = wrapper;
  syncBuiltinESMExports();
  try {
    const { resolveChanges } = await import('../lib/conflict-resolution.mjs?git=' + randomUUID());
    return { resolveChanges, calls };
  } finally {
    childProcess.execFile = real;
    syncBuiltinESMExports();
  }
}

const algorithm = '--diff-algorithm=histogram';
const unsupported = {
  code: 129,
  stderr: Buffer.from("error: unknown option `diff-algorithm=histogram'\nusage: git merge-file ...")
};
const digest = source => createHash('sha256').update(source).digest('hex');
const original = 'first\n2\n3\n4\nlast\n';

async function fixture(t, competing = false) {
  const { dir } = await temporaryWorkspace(t, 'peyton-git-compat-');
  const files = {},
    inputs = [];
  const names = ['notes.txt', 'plan.txt'];
  for (const name of names) {
    await writeFile(join(dir, name), original);
    files[name] = { sha256: digest(original) };
  }
  for (const [id, body] of [
    ['one', original.replace('first', 'FIRST')],
    ['two', original.replace(competing ? 'first' : 'last', 'LAST')]
  ]) {
    const tree = join(dir, id);
    await mkdir(tree);
    const changes = [];
    for (const path of names) {
      await writeFile(join(tree, path), body);
      changes.push({ path, change: 'modified', before: digest(original), after: digest(body) });
    }
    inputs.push({ ticket: { id }, tree, changes });
  }
  return async reject => {
    const { resolveChanges, calls } = await resolver(reject);
    return { ...(await resolveChanges({ path: dir }, inputs, files)), calls };
  };
}

test('older Git retries an unsupported diff algorithm once, then combines independent changes using diff3', async t => {
  const run = await fixture(t);
  const { report, overrides, calls } = await run(args => args.includes(algorithm) && unsupported);
  assert.equal(report.resolved, 2, JSON.stringify(report.files));
  assert.equal(report.blocked, 0);
  for (const path of ['notes.txt', 'plan.txt']) assert.equal(overrides.get(path).toString(), original.toUpperCase());
  assert.equal(calls.length, 3);
  assert.ok(calls[0].args.includes(algorithm));
  for (const call of calls.slice(1))
    assert.deepEqual(call.args, ['merge-file', '-p', '--diff3', 'left', 'base', 'right']);
  assert.ok(calls[1].timeout > 0 && calls[1].timeout <= calls[0].timeout);
});
test('older Git still reports overlapping edits instead of silently choosing a side', async t => {
  const run = await fixture(t, true);
  const { report, overrides } = await run(args => args.includes(algorithm) && unsupported);
  assert.equal(overrides.size, 0);
  assert.equal(report.blocked, 2);
  for (const file of report.files) assert.equal(file.conflicts, 1);
});
test('Git errors remain distinct from conflicts and parser failures without disclosing diagnostic text', async t => {
  const run = await fixture(t);
  for (const [cause, reason] of [
    [{ code: 129, stderr: "error: unknown option `diff3'" }, /129/],
    [{ code: 128, stderr: 'fatal: synthetic diagnostic' }, /128/],
    [{ code: 'ENOENT' }, /unavailable|missing|not found/i],
    [{ code: 'EACCES' }, /permission/i],
    [{ killed: true, signal: 'SIGTERM' }, /time/i],
    [{ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }, /output/i]
  ]) {
    const { report, calls, overrides } = await run(() => cause);
    assert.equal(report.blocked, 2);
    assert.equal(calls.length, 2);
    assert.equal(overrides.size, 0);
    for (const file of report.files) {
      assert.match(file.reason, /Git merge-file/);
      assert.match(file.reason, reason);
      assert.doesNotMatch(file.reason, /syntax|parser|synthetic diagnostic/i);
    }
  }
});
