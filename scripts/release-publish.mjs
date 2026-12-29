import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, writeFile, mkdir, lstat, access, realpath } from 'node:fs/promises';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import net from 'node:net';
import { updateBuild } from './update-build.mjs';
import { readBuildInfo } from '../lib/build-info.mjs';
import { initializeWorkRoot } from '../lib/server/work-profile.mjs';
import { createStore } from '../lib/store.mjs';
const execute = promisify(execFile),
  defaultRoot = dirname(dirname(fileURLToPath(import.meta.url)));
export const publishTarget = {
  repository: 'ross-mulcahy/peyton',
  remote: 'https://github.com/ross-mulcahy/peyton.git',
  branch: 'main'
};
const digest = value => createHash('sha256').update(value).digest('hex');
const top = new Set([
  '.env.example',
  '.gitignore',
  // Reviewed, plaintext repository tooling; unknown root dotfiles stay refused.
  '.git-blame-ignore-revs',
  '.prettierignore',
  '.prettierrc.json',
  'eslint.config.mjs',
  'tsconfig.json',
  'AGENTS.md',
  'README.md',
  'LICENSE',
  'package.json',
  'package-lock.json',
  'build-info.json',
  'build-history.json',
  'server.mjs'
]);
export function publishable(path) {
  if (path === '.env.example') return true;
  if (
    path
      .split('/')
      .some(s =>
        /^(?:data|node_modules|dist|coverage|\.cache|\.git|\.env(?:\..*)?|\.ssh|\.aws|\.codex|\.agents|\.promptfoo|credentials?|secrets?)$/i.test(
          s
        )
      )
  )
    return false;
  return (
    top.has(path) ||
    /^(?:lib|public|scripts|skills|test|evals|docs|\.github)\/.+\.(?:mjs|js|ts|tsx|jsx|json|swift|css|html|md|sh|toml|yml|yaml|txt)$/.test(
      path
    )
  );
}
const documentationOnly = path => /^(?:docs\/.+\.md|README\.md|AGENTS\.md|LICENSE)$/.test(path);
async function changedPaths(root) {
  return (await git(root, 'status', '--porcelain', '-z', '--untracked-files=all'))
    .split('\0')
    .filter(Boolean)
    .map(line => line.slice(3));
}
const git = (root, ...args) =>
  execute('git', args, { cwd: root, timeout: 30000, maxBuffer: 128 * 1024 * 1024 }).then(r => r.stdout);
export async function sourceManifest(root) {
  const paths = [
      ...new Set(
        (await git(root, 'ls-files', '--cached', '--others', '--exclude-standard', '-z')).split('\0').filter(Boolean)
      )
    ].sort(),
    files = [];
  for (const path of paths) {
    if (!publishable(path)) throw Error(`Refusing unexpected or sensitive source path: ${path}`);
    try {
      const info = await lstat(join(root, path));
      if (!info.isFile() || info.isSymbolicLink() || info.size > 2 * 1024 * 1024)
        throw Error(`Refusing symlink, non-file or oversized source: ${path}`);
      const bytes = await readFile(join(root, path));
      if (bytes.includes(0) || !Buffer.from(bytes.toString('utf8')).equals(bytes))
        throw Error(`Refusing binary source: ${path}`);
      files.push({ path, sha256: digest(bytes), mode: info.mode & 0o111 });
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      files.push({ path, deleted: true });
    }
  }
  return { files, sha256: digest(JSON.stringify(files)) };
}
function credentialValues(value, result = []) {
  if (value && typeof value === 'object')
    for (const [key, v] of Object.entries(value)) {
      if (/api.?key|token|password|secret|credential/i.test(key) && typeof v === 'string' && v.length >= 12)
        result.push(v);
      else if (v && typeof v === 'object') credentialValues(v, result);
    }
  return result;
}
export async function knownCredentialScan(root, manifest) {
  const values = credentialValues(process.env);
  for (const path of ['.env', 'data/connections.private.json']) {
    try {
      const content = await readFile(join(root, path), 'utf8');
      if (path.endsWith('.json')) credentialValues(JSON.parse(content), values);
      else
        for (const line of content.split('\n')) {
          const match = line.match(/^\s*(?:export\s+)?([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/);
          if (match && /key|token|password|secret|credential/i.test(match[1])) {
            const v = match[2].replace(/^['"]|['"]$/g, '');
            if (v.length >= 12) values.push(v);
          }
        }
    } catch (error) {
      if (error.code !== 'ENOENT') throw Error('Could not inspect local credential settings; refusing to publish.');
    }
  }
  const needles = [...new Set(values.flatMap(v => [v, Buffer.from(v).toString('base64'), encodeURIComponent(v)]))];
  const check = (body, path) => {
    if (needles.some(value => body.includes(value)))
      throw Error(`Configured credential detected in ${path}; nothing was pushed.`);
  };
  for (const file of manifest.files.filter(f => !f.deleted))
    check(await readFile(join(root, file.path), 'utf8'), file.path);
  // Inspect every historical blob, including credentials removed by a later commit.
  const objects = (await git(root, 'rev-list', '--objects', 'main')).split('\n').filter(Boolean),
    ids = objects.map(line => line.split(' ')[0]);
  for (const oid of ids) {
    const type = (await git(root, 'cat-file', '-t', oid)).trim();
    if (type === 'blob') check(await git(root, 'cat-file', 'blob', oid), 'Git history');
  }
  return { configuredCredentialsCompared: new Set(values).size, credentialMatches: 0 };
}
export async function repositoryChecks(root, { remoteCheck = true, branch = publishTarget.branch } = {}) {
  if ((await realpath(root)) !== (await git(root, 'rev-parse', '--show-toplevel')).trim())
    throw Error('Run publishing from Peyton’s own repository root.');
  const current = (await git(root, 'branch', '--show-current')).trim();
  if (current !== branch && !(branch === publishTarget.branch && /^release\/v[\w.-]+$/.test(current)))
    throw Error(
      'Release publishing starts from main (or retries from its own release/ branch); it never force-pushes.'
    );
  if ((await git(root, 'remote', 'get-url', 'origin')).trim() !== publishTarget.remote)
    throw Error('Origin must be the approved ross-mulcahy/peyton HTTPS repository.');
  if (remoteCheck) {
    const repo = JSON.parse(
      (
        await execute('gh', ['repo', 'view', publishTarget.repository, '--json', 'nameWithOwner,viewerPermission'], {
          cwd: root,
          timeout: 30000
        })
      ).stdout
    );
    if (
      repo.nameWithOwner !== publishTarget.repository ||
      !['ADMIN', 'MAINTAIN', 'WRITE'].includes(repo.viewerPermission)
    )
      throw Error('GitHub write access to the approved repository is unavailable.');
    const head = (
      await execute('gh', ['api', `repos/${publishTarget.repository}/git/ref/heads/main`, '--jq', '.object.sha'], {
        cwd: root,
        timeout: 30000
      })
    ).stdout.trim();
    try {
      await git(root, 'merge-base', '--is-ancestor', head, 'HEAD');
    } catch {
      throw Error(
        'GitHub main changed or is ahead. Fetch and review/merge it first; publishing will not overwrite remote work.'
      );
    }
  }
}
async function scanner(root) {
  if (process.env.GITLEAKS_BIN) {
    await access(process.env.GITLEAKS_BIN);
    return process.env.GITLEAKS_BIN;
  }
  try {
    await execute('gitleaks', ['version']);
    return 'gitleaks';
  } catch {}
  const cached = join(root, '.cache/tools/gitleaks');
  try {
    await access(cached);
    return cached;
  } catch {
    throw Error('Install Gitleaks or set GITLEAKS_BIN. Secret scanning is required; no scan is skipped.');
  }
}
async function secretChecks(root, output, step) {
  const bin = await scanner(root),
    config = join(output, 'gitleaks.toml');
  await writeFile(config, '[extend]\nuseDefault = true\n', { mode: 0o600 });
  for (const scope of ['history', 'staged'])
    await step(`secret-${scope}`, bin, [
      'git',
      '.',
      ...(scope === 'history' ? ['--log-opts=main'] : ['--staged']),
      '--config',
      config,
      '--gitleaks-ignore-path',
      '/dev/null',
      '--ignore-gitleaks-allow',
      '--redact=100',
      '--no-banner',
      '--report-format',
      'json',
      '--report-path',
      join(output, `secret-${scope}.json`)
    ]);
}
async function nativeChecks(root, output, step) {
  if (process.platform !== 'darwin')
    throw Error('Publishing Peyton desktop updates requires macOS and native verification.');
  await step('desktop-package', 'npm', ['run', 'desktop:package']);
  const bundle = join(root, 'dist/Peyton.app');
  await step('codesign', '/usr/bin/codesign', ['--verify', '--deep', '--strict', bundle]);
  await nativeFixture(output, bundle, step, false);
  await nativeFixture(output, bundle, step, true);
}
async function nativeFixture(output, bundle, step, isolated) {
  const folder = join(output, 'work-smoke');
  if (isolated) {
    await mkdir(folder, { mode: 0o700 });
    initializeWorkRoot(await realpath(folder));
  }
  const fixture = isolated ? join(folder, 'data') : join(output, 'smoke-data');
  const store = createStore(fixture);
  try {
    const project = store.put('projects', {
      id: randomUUID(),
      name: 'Native release fixture',
      workspace: 'work',
      brief: 'Synthetic smoke fixture',
      context: {},
      decisions: [],
      path: '',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });
    store.newTicket(project, {
      title: 'Preserved native smoke ticket',
      requirements: 'Synthetic fixture only',
      acceptance: 'Visible in native shell'
    });
  } finally {
    store.close();
  }
  const port = await new Promise((accept, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = /** @type {import('node:net').AddressInfo} */ (s.address()).port;
      s.close(() => accept(p));
    });
  });
  await step(
    isolated ? 'native-work-smoke' : 'native-smoke',
    join(bundle, 'Contents/MacOS/Peyton'),
    ['--smoke-test', '--smoke-recovery', ...(isolated ? ['--smoke-work'] : [])],
    {
      PEYTON_SMOKE_DATA_DIR: fixture,
      PEYTON_SMOKE_SUPPORT_DIR: join(output, isolated ? 'work-smoke-support' : 'smoke-support'),
      PEYTON_SMOKE_PORT: String(port)
    }
  );
}
export async function publishRelease(
  {
    root = defaultRoot,
    verify = repositoryChecks,
    checks,
    scan = secretChecks,
    push,
    onStep = console.log,
    localTests = false
  } = /**
   * @type {{
   *   root?: string,
   *   verify?: (root: string) => Promise<void>,
   *   checks?: (options: { root: string, output: string, step: Function, docsOnly: boolean }) => Promise<void>,
   *   scan?: (root: string, output: string, step: Function) => Promise<void>,
   *   push?: Function,
   *   localTests?: boolean,
   *   onStep?: (message: string) => void
   * }}
   */ ({})
) {
  root = await realpath(root);
  await verify(root);
  if ((await git(root, 'diff', '--cached', '--name-only')).trim())
    throw Error(
      'The index already has staged edits. Leave release changes unstaged so they cannot be mixed with a partial commit.'
    );
  const output = join(root, '.cache/releases', new Date().toISOString().replaceAll(':', '-') + '-' + randomUUID());
  await mkdir(output, { recursive: true, mode: 0o700 });
  const report = {
    version: 1,
    repository: publishTarget.repository,
    branch: 'main',
    startedAt: new Date().toISOString(),
    status: 'checking',
    steps: []
  };
  let stagedTree = null;
  const save = () => writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  const step = async (name, file, args, extraEnv = {}) => {
    onStep(`Checking ${name}…`);
    try {
      /** @type {NodeJS.ProcessEnv} */
      const env = { ...process.env, ...extraEnv };
      delete env.GITLEAKS_CONFIG;
      delete env.GITLEAKS_CONFIG_TOML;
      const result = await execute(file, args, { cwd: root, env, timeout: 15 * 60 * 1000, maxBuffer: 8 * 1024 * 1024 });
      await writeFile(join(output, name + '.log'), result.stdout + result.stderr, { mode: 0o600 });
      report.steps.push({ name, passed: true });
      await save();
      return result;
    } catch (error) {
      await writeFile(join(output, name + '.log'), String(error.stdout ?? '') + String(error.stderr ?? ''), {
        mode: 0o600
      });
      report.steps.push({ name, passed: false });
      throw Error(`${name} failed. See ${join(output, name + '.log')}. Nothing was pushed.`);
    }
  };
  try {
    // Generate release metadata before freezing the checked source tree.
    const changedBefore = await changedPaths(root),
      manifestBefore = await readFile(join(root, 'build-info.json'), 'utf8').catch(() => '');
    await updateBuild(root);
    const before = await sourceManifest(root),
      head = (await git(root, 'rev-parse', 'HEAD')).trim();
    const manifestChanged = manifestBefore !== (await readFile(join(root, 'build-info.json'), 'utf8').catch(() => ''));
    report.release = readBuildInfo(root);
    report.source = before.sha256;
    await save();
    report.credentials = await knownCredentialScan(root, before);
    // Documentation-only releases skip the app checks and native package: they
    // change nothing that runs. Secret scans and every other gate still apply.
    report.docsOnly = !manifestChanged && changedBefore.length > 0 && changedBefore.every(documentationOnly);
    if (checks) await checks({ root, output, step, docsOnly: report.docsOnly });
    else if (!report.docsOnly) {
      await step('validation', 'npm', ['run', 'validate']);
      await nativeChecks(root, output, step);
    }
    if ((await sourceManifest(root)).sha256 !== before.sha256 || (await git(root, 'rev-parse', 'HEAD')).trim() !== head)
      throw Error('Source changed while checks ran. Rerun the release command; nothing was committed or pushed.');
    await verify(root);
    if ((await git(root, 'diff', '--cached', '--name-only')).trim())
      throw Error('The index changed while checks ran; refusing to mix staged work.');
    await git(root, 'add', '--all', '--', ...before.files.map(f => f.path));
    stagedTree = (await git(root, 'write-tree')).trim();
    await scan(root, output, step);
    if (
      (await sourceManifest(root)).sha256 !== before.sha256 ||
      (await git(root, 'write-tree')).trim() !== stagedTree ||
      (await git(root, 'rev-parse', 'HEAD')).trim() !== head
    )
      throw Error('Source or index changed during secret scanning. Rerun checks; nothing was pushed.');
    const names = (await git(root, 'diff', '--cached', '--name-only')).split('\n').filter(Boolean);
    if (names.some(p => !publishable(p))) throw Error('Unexpected staged path; refusing publication.');
    // Local commits made since main, plus any checked uncommitted source, go on a
    // fresh release branch.
    // A retry after a failed push resumes from the release branch it left behind.
    const current = (await git(root, 'branch', '--show-current')).trim(),
      retrying = current.startsWith('release/');
    const branch = (report.branch = retrying
      ? current
      : `release/v${report.release.version}-build${report.release.build}-${Date.now().toString(36)}`);
    if (!retrying) await git(root, 'checkout', '-b', branch);
    if (names.length) {
      onStep(`Checks passed. Committing source to ${branch}…`);
      const title = 'Release Peyton v' + report.release.version + ' · Build ' + report.release.build;
      await git(root, 'commit', '-m', title + (localTests ? ' [skip ci]' : ''));
      stagedTree = null;
    } else if (
      !(await git(root, 'rev-list', '--count', `origin/${publishTarget.branch}..HEAD`).catch(() => '1'))
        .trim()
        .match(/^[1-9]/)
    ) {
      await git(root, 'checkout', publishTarget.branch);
      throw Error('Nothing to release: the checked source matches GitHub main.');
    }
    const commit = (await git(root, 'rev-parse', 'HEAD')).trim();
    const skipHosted = (await git(root, 'log', '-1', '--format=%s')).trim().endsWith('[skip ci]');
    if (localTests && !skipHosted) throw Error('Retry would publish a commit without the requested CI skip marker.');
    report.commit = commit;
    report.status = 'committed';
    await save();
    await verify(root, { branch });
    if (
      (await sourceManifest(root)).sha256 !== before.sha256 ||
      (await git(root, 'rev-parse', 'HEAD')).trim() !== commit ||
      (await git(root, 'diff', '--cached', '--name-only')).trim()
    )
      throw Error('Source, index or HEAD changed after commit; review it before publishing.');
    onStep(`Pushing ${branch} and opening a pull request on ross-mulcahy/peyton…`);
    // Releases go through a pull request so the macOS Validate check runs and
    // the owner approves before anything reaches public main.
    if (push) report.pullRequest = await push({ root, commit, branch });
    else {
      await execute(
        'git',
        [
          '-c',
          'credential.helper=',
          '-c',
          'credential.helper=!gh auth git-credential',
          'push',
          '--set-upstream',
          'origin',
          branch
        ],
        { cwd: root, timeout: 120000, maxBuffer: 1000000 }
      );
      const remote = (
        await execute(
          'gh',
          ['api', `repos/${publishTarget.repository}/git/ref/heads/${branch}`, '--jq', '.object.sha'],
          { cwd: root, timeout: 30000 }
        )
      ).stdout.trim();
      if (remote !== commit) throw Error('Remote commit confirmation did not match. Review GitHub before retrying.');
      const body = `Release v${report.release.version} · Build ${report.release.build}.\n\nOpened by \`npm run release:publish\` after local validation${report.docsOnly ? ' (documentation-only: app checks skipped)' : ', native packaging and smoke test'}, Gitleaks scans and the configured-credential check passed. ${skipHosted ? 'Local validation only for this release. Hosted tests were skipped by request.' : 'Merge after the Validate check passes.'}`;
      report.pullRequest = (
        await execute(
          'gh',
          [
            'api',
            '-X',
            'POST',
            `repos/${publishTarget.repository}/pulls`,
            '-f',
            `title=Release Peyton v${report.release.version} · Build ${report.release.build}`,
            '-f',
            `head=${branch}`,
            '-f',
            'base=main',
            ...(skipHosted ? ['-F', 'draft=true'] : []),
            '-f',
            `body=${body}`,
            '--jq',
            '.html_url'
          ],
          { cwd: root, timeout: 30000 }
        )
      ).stdout.trim();
    }
    await git(root, 'checkout', publishTarget.branch);
    report.status = 'pull_request_opened';
    report.endedAt = new Date().toISOString();
    await save();
    onStep(
      `Opened ${report.pullRequest} for ${commit.slice(0, 8)}. Merge it after review, then run git pull. Report: ${join(output, 'report.json')}`
    );
    return report;
  } catch (error) {
    if (stagedTree && stagedTree === (await git(root, 'write-tree').catch(() => '')).trim())
      await git(root, 'reset', 'HEAD', '--', '.').catch(() => {});
    if (report.branch && report.status !== 'committed')
      await git(root, 'checkout', publishTarget.branch).catch(() => {});
    report.status = 'failed';
    report.error = error.message;
    report.endedAt = new Date().toISOString();
    await save();
    throw error;
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const localTests = process.argv.length === 3 && process.argv[2] === '--local-tests';
  if (process.argv.length > 2 && !localTests) {
    console.error('This release command accepts no skip-check or force-push flags.');
    process.exitCode = 1;
  } else
    await publishRelease({ localTests }).catch(error => {
      console.error(error.message);
      process.exitCode = 1;
    });
}
