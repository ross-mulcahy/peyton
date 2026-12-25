import test from 'node:test';
import assert from 'node:assert/strict';
import { lstatSync, unlinkSync, writeFileSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { addGoalFiles, validateGoalPaths } from '../lib/goal-files.mjs';

async function fixture(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'peyton-module-files-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'copy');
  const outside = join(dir, 'other');
  await mkdir(root);
  await mkdir(outside);
  return { root, outside, dir };
}
const file = (path, content = 'export const price = 3;\n') => ({ path, content });

test('accepts a bounded, unambiguous set of source and test paths', () => {
  const paths = ['web/pricing.mjs', 'web/pricing.test.mjs', 'test_x.py'];
  assert.deepEqual(validateGoalPaths(paths), paths);
  assert.deepEqual(validateGoalPaths(['foo-bar/styles.css', 'abc/A.cjs', 'test/index.js']), [
    'foo-bar/styles.css',
    'abc/A.cjs',
    'test/index.js'
  ]);
  assert.doesNotThrow(() => validateGoalPaths(['a'.repeat(197) + '.js']));
  for (const invalid of [
    null,
    'abc.js',
    [],
    [null],
    [1],
    ['x.js', 'y.js', 'z.js', 'a.js'],
    ['x.js', 'x.js'],
    ['a/x.js', 'a/X.js'],
    ['Web/x.js', 'web/y.js'],
    ['Web/a/x.js', 'Web/A/y.js']
  ])
    assert.throws(() => validateGoalPaths(invalid), { status: 400 });
});

test('rejects aliases, special names, traversal, ignored trees, hidden paths and non-source outputs', () => {
  for (const path of [
    '',
    '/tmp/file.js',
    './a.js',
    'src/../z.js',
    'a//file.js',
    'a\\b.js',
    'C:/x.js',
    'tmp/index.js/',
    'src/file..js',
    '_x/%2e%2e/a.js',
    '∕home/a.js',
    'äpp.js',
    'file\0.js',
    'file.js\n',
    'a.js ',
    'a b.js',
    'file.js:config',
    '-flag.js',
    'a'.repeat(198) + '.js',
    'src/.hidden.js',
    '.git/hook.js',
    '.agents/worker.js',
    'build/t.js',
    'src/DIST/index.mjs',
    'target/node_modules/z.js',
    'DerivedData/x.js',
    '__pycache__/x.py',
    'a.b/file.js',
    'a/con.js',
    'NUL/b.js',
    'test.jsx',
    'x.JS',
    'x.json',
    'README.md',
    'a.sh',
    'js'
  ]) {
    assert.throws(() => validateGoalPaths([path]), { status: 400 }, JSON.stringify(path));
  }
});

test('integrates exactly the declared files with private modes and preserves original text and primary work', async t => {
  const { root } = await fixture(t);
  await mkdir(join(root, 'web'));
  await writeFile(join(root, 'web', 'app.mjs'), 'primary');
  const paths = ['web/pricing.mjs', 'web/tests/pricing.test.mjs', 'css/screen.css'];
  const files = [file(paths[2], '/* prices */\n'), file(paths[0], '  export const unit="€";\n\n'), file(paths[1])];
  assert.deepEqual(await addGoalFiles(root, paths, files, new AbortController().signal), paths);
  for (const { path, content } of files) {
    const target = join(root, path);
    assert.equal(await readFile(target, 'utf8'), content);
    const info = await lstat(target);
    assert.equal(info.mode & 0o777, 0o600);
    assert.equal(info.nlink, 1);
  }
  assert.equal(await readFile(join(root, 'web', 'app.mjs'), 'utf8'), 'primary');
});

test('invalid worker output is rejected in full before making directories', async t => {
  const { root } = await fixture(t);
  const a = file('lib/one.js'),
    b = file('lib/two.js');
  const add = files => addGoalFiles(root, [a.path, b.path], files);
  for (const files of [
    undefined,
    {},
    [],
    [a],
    [a, b, b],
    [a, null],
    [a, a],
    [a, file('lib/Two.js')],
    [a, file('foreign.js')],
    [a, { ...b, mode: 0o777 }],
    ...[null, 0, {}, '', '  \n', '\u0000', 'x\0y', '\ud800', 'a'.repeat(32001)].map(content => [
      a,
      file(b.path, content)
    ]),
    [file(a.path, 'a'), file(b.path, '€'.repeat(10667))]
  ]) {
    await assert.rejects(add(files), { status: 400 });
    assert.deepEqual(await readdir(root), []);
  }
  await add([file(a.path, 'é'.repeat(15999)), file(b.path, 'ab')]);
  assert.equal((await lstat(join(root, a.path))).size, 31998);
});

test('all paths are preflighted and primary outputs, case aliases and non-directory parents survive', async t => {
  const { root } = await fixture(t);
  await mkdir(join(root, 'Web'));
  const primary = join(root, 'Web', 'price.js');
  await writeFile(primary, 'primary');
  await writeFile(join(root, 'file'), 'regular');
  for (const collision of ['Web/price.js', 'Web/PRICE.js', 'web/other.js', 'file/child.js']) {
    const paths = ['new/a.js', collision];
    await assert.rejects(
      addGoalFiles(
        root,
        paths,
        paths.map(p => file(p))
      ),
      { status: 409 }
    );
    assert.equal(await readFile(primary, 'utf8'), 'primary');
    assert.equal(await readFile(join(root, 'file'), 'utf8'), 'regular');
    assert.deepEqual((await readdir(root)).sort(), ['Web', 'file']);
  }
});

test('symlinked roots, parents, existing and dangling leaf links cannot redirect file creation', async t => {
  const { dir, root, outside } = await fixture(t);
  await writeFile(join(outside, 'original.js'), 'preserve');
  await symlink(root, join(dir, 'alias'));
  await symlink(outside, join(root, 'linked'));
  await symlink(join(outside, 'original.js'), join(root, 'replace.js'));
  await symlink(join(outside, 'missing.js'), join(root, 'missing.js'));
  for (const [base, path] of [
    [join(dir, 'alias'), 'x.js'],
    [root, 'linked/more/x.js'],
    [root, 'replace.js'],
    [root, 'missing.js']
  ])
    await assert.rejects(addGoalFiles(base, [path], [file(path)]), { status: 409 });
  assert.deepEqual(await readdir(outside), ['original.js']);
  assert.equal(await readFile(join(outside, 'original.js'), 'utf8'), 'preserve');
  assert.equal((await lstat(join(root, 'missing.js'))).isSymbolicLink(), true);
});

// Simulate a competing filesystem action at a cancellation checkpoint after
// the first file is on disk. No timers or permission-dependent failures.
function afterWrite(path, action) {
  let triggered = false;
  return {
    get aborted() {
      if (!triggered && lstatSync(path, { throwIfNoEntry: false })?.size) {
        triggered = true;
        return action();
      }
      return false;
    }
  };
}

test('cancellation before and after the first write rolls back only newly created paths', async t => {
  const { root } = await fixture(t);
  await mkdir(join(root, 'existing'));
  const paths = ['existing/new/one.js', 'nested/another/two.js'];
  const add = signal =>
    addGoalFiles(
      root,
      paths,
      paths.map(p => file(p)),
      signal
    );
  await assert.rejects(add(AbortSignal.abort()), { name: 'AbortError' });
  await assert.rejects(add(afterWrite(join(root, paths[0]), () => true)), { name: 'AbortError' });
  assert.deepEqual(await readdir(root), ['existing']);
  assert.deepEqual(await readdir(join(root, 'existing')), []);
});

test('a late collision rolls back the first write without removing the conflicting file or its parent', async t => {
  const { root } = await fixture(t);
  const paths = ['new/first.js', 'other/last.js'];
  const signal = afterWrite(join(root, paths[0]), () => {
    writeFileSync(join(root, paths[1]), 'concurrent primary', { flag: 'wx' });
    return false;
  });
  await assert.rejects(
    addGoalFiles(
      root,
      paths,
      paths.map(p => file(p)),
      signal
    ),
    { status: 409 }
  );
  assert.deepEqual(await readdir(root), ['other']);
  assert.equal(await readFile(join(root, paths[1]), 'utf8'), 'concurrent primary');
});

test('rollback preserves a replacement inode even when the file name is the same', async t => {
  const { root } = await fixture(t);
  const paths = ['web/first.js', 'web/second.js'];
  const first = join(root, paths[0]);
  const signal = afterWrite(first, () => {
    unlinkSync(first);
    writeFileSync(first, 'replacement', { flag: 'wx' });
    return true;
  });
  await assert.rejects(
    addGoalFiles(
      root,
      paths,
      paths.map(p => file(p)),
      signal
    ),
    { name: 'AbortError' }
  );
  assert.equal(await readFile(first, 'utf8'), 'replacement');
  assert.deepEqual(await readdir(join(root, 'web')), ['first.js']);
});

test('a same-size change during integration fails byte verification and rolls back both created files', async t => {
  const { root } = await fixture(t);
  const paths = ['one.js', 'two.js'];
  const first = join(root, paths[0]);
  const signal = afterWrite(first, () => {
    writeFileSync(first, 'changed');
    return false;
  });
  await assert.rejects(
    addGoalFiles(
      root,
      paths,
      paths.map(p => file(p, 'initial')),
      signal
    ),
    { status: 409 }
  );
  assert.deepEqual(await readdir(root), []);
});
