import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { goalTestProfile, runVerification } from '../lib/verification.mjs';
import { goalTestSignal } from '../lib/test-integrity.mjs';

async function fixture(t, goalRuntime = 'python') {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'peyton-product-')));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const path = join(parent, 'product');
  await mkdir(path);
  const project = { path, goalProject: true, goalRuntime, testProfile: goalTestProfile(goalRuntime) };
  const verify = async commandImpl =>
    (
      await runVerification({
        project,
        outputDirectory: join(parent, 'reports'),
        signal: new AbortController().signal,
        onEvent: () => {},
        commandImpl
      })
    ).report;
  return { path, project, verify };
}

test('product checks only run the host profile for the selected runtime', async t => {
  assert.deepEqual(goalTestProfile().commands[0].argv, [process.execPath, '--test']);
  assert.throws(() => goalTestProfile('ruby'), /Unsupported goal runtime/);
  const { project, verify } = await fixture(t);
  project.testProfile.commands[0].argv = ['/bin/true'];
  await assert.rejects(verify(), /profile changed/);
  project.testProfile = goalTestProfile('node');
  await assert.rejects(verify(), /profile changed/);
  project.testProfile = goalTestProfile('python');
  project.testProfile.targets.push('app.py');
  await assert.rejects(verify(), /profile changed/);
});

test('product checks fail closed on stale bytecode, redirected scratch space and source changes', async t => {
  const { path, verify } = await fixture(t);
  await symlink('..', join(path, '.peyton-test-output'));
  await assert.rejects(verify(), /output folder/);
  await rm(join(path, '.peyton-test-output'));
  const cache = join(path, '__pycache__');
  await mkdir(cache);
  await writeFile(join(cache, 'app.cpython-39.pyc'), 'stale');
  assert.match((await verify()).checks[0].error, /bytecode/);
  await rm(cache, { recursive: true });
  const result = await verify(async (argv, options) => {
    assert.equal(options.held && options.goal && options.readOnly, true);
    assert.deepEqual(argv, [
      '/usr/bin/python3',
      '-I',
      '-B',
      '-S',
      '-m',
      'unittest',
      'discover',
      '-s',
      '.',
      '-p',
      'test*.py'
    ]);
    await writeFile(join(path, 'app.py'), 'changed');
    return { passed: true, log: 'Ran 1 test in 0.001s\n\nOK\n', exitCode: 0 };
  });
  assert.equal(result.passed, false);
  assert.match(result.checks.at(-1).error, /Source files changed/);
});

test('product test counts exclude skipped and expected failures and require the selected runner summary', () => {
  const python = log => goalTestSignal(log, 'python');
  assert.equal(python('5 passed\nRan 0 tests in 0.000s\n\nOK').status, 'zero');
  assert.equal(python('Ran 2 tests in 0.001s\nOK (skipped=2)').status, 'zero');
  assert.equal(python('Ran 2 tests in 0.001s\nOK (expected failures=2)').status, 'zero');
  assert.equal(python('Ran 4 tests in 0.001s\nOK (skipped=2, expected failures=1)').count, 1);
  assert.equal(python('Ran 1 test in 0.001s\nFAILED (errors=1)').status, 'unknown');
  assert.equal(python('# tests 3\n# pass 3').status, 'unknown');
  assert.equal(goalTestSignal('Ran 4 tests in 0.001s\nOK').status, 'unknown');
  const tap =
    '5 passed\n# tests 3\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 1\n# todo 1\n# duration_ms 2';
  assert.equal(goalTestSignal(tap).count, 1);
  assert.equal(goalTestSignal(tap.replace('pass 1', 'pass 0').replace('tests 3', 'tests 2')).status, 'zero');
});

test(
  'sandboxed Python discovers real product tests without site packages, bytecode, network or source writes',
  {
    skip: process.platform !== 'darwin'
  },
  async t => {
    const { path, verify } = await fixture(t);
    await writeFile(join(path, 'app.py'), 'def answer(): return 42\n');
    await writeFile(join(path, '..', 'private.txt'), 'private');
    const tests = join(path, 'test_app.py');
    await writeFile(
      tests,
      `import unittest, sys, os, socket, pathlib
from app import answer

class ProductTests(unittest.TestCase):
    @unittest.skip("excluded")
    def test_skip(self): pass

    def test_product(self):
        self.assertEqual(answer(), 42)
        self.assertTrue(sys.flags.isolated and sys.flags.no_site and sys.flags.dont_write_bytecode)
        self.assertFalse(any("site-packages" in p for p in sys.path))
        self.assertNotIn("PYTHONPATH", os.environ)
        self.assertEqual(os.environ["PYTHONDONTWRITEBYTECODE"], "1")
        with self.assertRaises(PermissionError):
            pathlib.Path("app.py").write_text("overwritten")
        with self.assertRaises(PermissionError):
            pathlib.Path("../private.txt").read_text()
        with self.assertRaises(PermissionError):
            with socket.socket() as sock:
                sock.bind(("127.0.0.1", 0))
        print("100 passed")
`
    );
    const result = await verify();
    assert.equal(result.passed, true, JSON.stringify(result.checks));
    assert.deepEqual(result.checks[0].tests, { status: 'observed', count: 1 });
    assert.equal((await readdir(path)).includes('__pycache__'), false);
    for (const body of [
      'print("Ran 4 tests in 0.101s\\nOK")',
      'import unittest\n@unittest.skip("excluded")\nclass Case(unittest.TestCase):\n    def test_skip(self): pass'
    ]) {
      await writeFile(tests, body);
      const report = await verify();
      assert.equal(report.passed, false);
      assert.deepEqual(report.checks[0].tests, { status: 'zero', count: 0 });
    }
  }
);
