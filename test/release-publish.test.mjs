import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { updateBuild } from '../scripts/update-build.mjs';
import {
  publishRelease,
  publishable,
  sourceManifest,
  knownCredentialScan,
  repositoryChecks,
  publishTarget
} from '../scripts/release-publish.mjs';
const exec = promisify(execFile);
async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'peyton-release-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const p of ['lib', 'public', 'scripts', 'skills', 'evals']) await mkdir(join(root, p));
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'peyton', version: '0.1.0' }));
  await writeFile(join(root, 'server.mjs'), '// synthetic fixture');
  await writeFile(join(root, 'README.md'), 'Synthetic public source');
  await writeFile(join(root, '.gitignore'), '.cache/\ndata/\n.env\n');
  const git = (...args) =>
    exec('git', args, {
      cwd: root,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Synthetic',
        GIT_AUTHOR_EMAIL: 'synthetic@example.test',
        GIT_COMMITTER_NAME: 'Synthetic',
        GIT_COMMITTER_EMAIL: 'synthetic@example.test'
      }
    }).then(r => r.stdout);
  await git('init', '--initial-branch=main');
  await git('add', '.');
  await git('commit', '-m', 'Synthetic baseline');
  await git('remote', 'add', 'origin', publishTarget.remote);
  return {
    root,
    git,
    options: {
      root,
      verify: (r, o) => repositoryChecks(r, { remoteCheck: false, ...o }),
      checks: async () => {},
      scan: async () => {},
      push: async () => {},
      onStep: () => {}
    }
  };
}
test('publishing paths reject private, binary and generated state even when inside a source directory', () => {
  for (const path of [
    'README.md',
    'LICENSE',
    '.env.example',
    '.git-blame-ignore-revs',
    '.prettierignore',
    '.prettierrc.json',
    'eslint.config.mjs',
    'tsconfig.json',
    'scripts/release.mjs',
    'docs/REQUIREMENTS.md',
    'test/source.test.mjs'
  ])
    assert.equal(publishable(path), true, path);
  for (const path of [
    'data/tickets.json',
    '.env',
    '.env.local',
    '.npmrc',
    '.gitconfig',
    '.unknown-tool.json',
    'docs/secrets/key.json',
    'public/screenshot.png',
    'dist/Peyton.app',
    'test/output.sqlite',
    'private.txt'
  ])
    assert.equal(publishable(path), false, path);
});
test('reviewed root tooling files remain in the scanned source manifest', async t => {
  const f = await fixture(t);
  const tooling = {
    '.git-blame-ignore-revs': '# Synthetic formatting commit\n' + 'a'.repeat(40) + '\n',
    '.prettierignore': 'data/\n.cache/\n',
    '.prettierrc.json': '{"singleQuote":true}\n',
    'eslint.config.mjs': 'export default [];\n',
    'tsconfig.json': '{"compilerOptions":{"noEmit":true}}\n'
  };
  for (const [path, content] of Object.entries(tooling)) await writeFile(join(f.root, path), content);
  const manifest = await sourceManifest(f.root);
  for (const path of Object.keys(tooling)) {
    const file = manifest.files.find(file => file.path === path);
    assert.match(file?.sha256 ?? '', /^[a-f0-9]{64}$/, path);
    assert.equal(file.deleted, undefined);
  }
  // Exact names do not exempt these files from the existing binary guard.
  await writeFile(join(f.root, '.prettierignore'), Buffer.from([0]));
  await assert.rejects(sourceManifest(f.root), /Refusing binary source/);
});
test('automatic publishing commits and pushes only after every gate succeeds', async t => {
  const f = await fixture(t),
    order = [];
  await writeFile(join(f.root, 'README.md'), 'Checked updated public source');
  const before = (await f.git('rev-parse', 'HEAD')).trim();
  let pushed;
  const report = await publishRelease({
    ...f.options,
    checks: async ({ docsOnly }) => {
      order.push('checks');
      assert.equal(docsOnly, false);
    },
    scan: async () => order.push('scan'),
    push: async ({ root, commit, branch }) => {
      order.push('push');
      pushed = branch;
      assert.notEqual(commit, before);
      assert.match(branch, /^release\/v0\.1\.0-build/);
      assert.equal((await f.git('branch', '--show-current')).trim(), branch);
      assert.equal((await f.git('status', '--porcelain')).trim(), '');
      return 'https://github.com/example/pull/1';
    }
  });
  assert.deepEqual(order, ['checks', 'scan', 'push']);
  assert.equal(report.status, 'pull_request_opened');
  assert.equal(report.pullRequest, 'https://github.com/example/pull/1');
  // Main is untouched locally; the release commit lives only on its branch until the PR merges.
  assert.equal((await f.git('branch', '--show-current')).trim(), 'main');
  assert.equal((await f.git('rev-parse', 'main')).trim(), before);
  assert.match((await f.git('log', '-1', '--format=%s', pushed)).trim(), /^Release Peyton/);
});
test('failed checks never stage, commit or push source', async t => {
  const f = await fixture(t),
    before = await f.git('rev-parse', 'HEAD');
  await writeFile(join(f.root, 'README.md'), 'Unpublished changes');
  let pushed = false;
  await assert.rejects(
    publishRelease({
      ...f.options,
      checks: async () => {
        throw Error('Synthetic test failure');
      },
      push: async () => (pushed = true)
    }),
    /test failure/
  );
  assert.equal(await f.git('rev-parse', 'HEAD'), before);
  assert.equal((await f.git('diff', '--cached', '--name-only')).trim(), '');
  assert.equal(pushed, false);
});
test('secret scan failures unstage only owned changes and never create a commit', async t => {
  const f = await fixture(t),
    before = await f.git('rev-parse', 'HEAD');
  await writeFile(join(f.root, 'README.md'), 'Pending source');
  await assert.rejects(
    publishRelease({
      ...f.options,
      scan: async () => {
        throw Error('Synthetic secret finding');
      }
    }),
    /secret finding/
  );
  assert.equal(await f.git('rev-parse', 'HEAD'), before);
  assert.equal((await f.git('diff', '--cached', '--name-only')).trim(), '');
  assert.equal(await readFile(join(f.root, 'README.md'), 'utf8'), 'Pending source');
});
test('source changes during validation invalidate all gates; pre-staged work is preserved', async t => {
  const f = await fixture(t);
  await assert.rejects(
    publishRelease({ ...f.options, checks: async () => writeFile(join(f.root, 'README.md'), 'Changed during checks') }),
    /Source changed/
  );
  await f.git('add', 'README.md');
  await assert.rejects(publishRelease(f.options), /already has staged/);
  assert.equal((await f.git('diff', '--cached', '--name-only')).trim(), 'README.md');
});
test('wrong remotes, feature branches, unsafe files and index changes cannot publish', async t => {
  const f = await fixture(t);
  await f.git('remote', 'set-url', 'origin', 'https://github.com/example/wrong.git');
  await assert.rejects(publishRelease(f.options), /Origin must/);
  await f.git('remote', 'set-url', 'origin', publishTarget.remote);
  await f.git('checkout', '-b', 'feature');
  await assert.rejects(publishRelease(f.options), /starts from main/);
  await f.git('checkout', 'main');
  await writeFile(join(f.root, 'private.txt'), 'Private notes');
  await assert.rejects(sourceManifest(f.root), /Refusing unexpected/);
});
test('known credential comparisons cover current source and values removed in past commits without leaking them', async t => {
  const f = await fixture(t),
    secret = 'synthetic'.repeat(4);
  await writeFile(join(f.root, '.env'), 'CONTEXT7_API_KEY=' + secret);
  await writeFile(join(f.root, 'README.md'), 'Removed credential ' + secret);
  await f.git('add', 'README.md');
  await f.git('commit', '-m', 'Synthetic historical finding');
  await writeFile(join(f.root, 'README.md'), 'Clean current source');
  await assert.rejects(
    knownCredentialScan(f.root, await sourceManifest(f.root)),
    error => error.message.includes('Git history') && !error.message.includes(secret)
  );
});
test('network failure leaves a checked local commit ready for retry without rewriting history', async t => {
  const f = await fixture(t),
    before = await f.git('rev-parse', 'HEAD');
  await writeFile(join(f.root, 'README.md'), 'Checked release');
  await assert.rejects(
    publishRelease({
      ...f.options,
      push: async () => {
        throw Error('Synthetic network error');
      }
    }),
    /network error/
  );
  assert.notEqual(await f.git('rev-parse', 'HEAD'), before);
  assert.equal((await f.git('status', '--porcelain')).trim(), '');
  const committed = await f.git('rev-parse', 'HEAD'),
    branch = (await f.git('branch', '--show-current')).trim();
  assert.match(branch, /^release\//);
  const retry = await publishRelease(f.options);
  assert.equal(retry.branch, branch);
  assert.equal(await f.git('rev-parse', branch), committed);
  assert.equal((await f.git('branch', '--show-current')).trim(), 'main');
  assert.equal(await f.git('rev-parse', 'HEAD'), before);
});

test('documentation-only releases skip app checks but keep every other gate', async t => {
  const f = await fixture(t);
  await updateBuild(f.root);
  await f.git('add', '.');
  await f.git('commit', '-m', 'Synthetic build metadata');
  await mkdir(join(f.root, 'docs'), { recursive: true });
  await writeFile(join(f.root, 'docs', 'GUIDE.md'), 'Updated guide');
  let docsOnly = null,
    scanned = false;
  const report = await publishRelease({
    ...f.options,
    checks: async options => {
      docsOnly = options.docsOnly;
    },
    scan: async () => {
      scanned = true;
    },
    push: async () => 'https://github.com/example/pull/2'
  });
  assert.equal(docsOnly, true);
  assert.equal(report.docsOnly, true);
  assert.equal(scanned, true);
  await writeFile(join(f.root, 'server.mjs'), '// runtime change');
  const runtime = await publishRelease({
    ...f.options,
    checks: async options => {
      docsOnly = options.docsOnly;
    },
    push: async () => 'https://github.com/example/pull/3'
  });
  assert.equal(docsOnly, false);
  assert.equal(runtime.docsOnly, false);
});

test('local-tests marks just the release commit and keeps all local gates', async t => {
  const f = await fixture(t),
    order = [];
  await writeFile(join(f.root, 'server.mjs'), '// runtime update');
  const r = await publishRelease({
    ...f.options,
    localTests: true,
    checks: async ({ docsOnly }) => {
      assert.equal(docsOnly, false);
      order.push('checks');
    },
    scan: async () => order.push('scan'),
    push: async ({ commit }) => {
      assert.match(await f.git('log', '-1', '--format=%s', commit), /\[skip ci\]/);
      order.push('push');
      return 'https://github.com/example/pull/2';
    }
  });
  assert.equal(r.status, 'pull_request_opened');
  assert.deepEqual(order, ['checks', 'scan', 'push']);
  assert.doesNotMatch(await f.git('log', '-1', '--format=%s', 'main'), /\[skip ci\]/);
});
