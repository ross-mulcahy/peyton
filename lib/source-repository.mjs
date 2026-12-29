// Separate Git database. Neither the project's Git config, index, history nor hooks
// can affect the private mirror. Every ref starts with an allowlisted snapshot.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { access, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { isSensitivePath } from './sensitive-paths.mjs';
import { untrackedNames } from './ticket-workspace.mjs';
import { fail } from './store.mjs';

const exec = promisify(execFile);
const digest = value => createHash('sha256').update(value).digest('hex');
const extra =
  /^(?:vendor|coverage|target|cache|__pycache__|logs?|backups?|artifacts?|private|real[-_ ]?emails?|credentials?|secrets?|accounts?|sessions?|messages?|exports?|downloads?|tmp|out|venv|Pods)$/i;
const formats =
  /\.(?:swift|py|mjs|cjs|js|ts|tsx|jsx|html?|css|scss|sh|bash|zsh|vue|svelte|rb|go|rs|java|kt|c|cpp|h|hpp|cs|php|sql|md|toml|gradle|xml|dart|lua|exs?|fs|scala|r|pl|less|graphql|proto)$/i;
const special =
  /^(?:README|LICENSE|Makefile|Dockerfile|Gemfile|go\.(?:mod|sum)|Cargo.lock|package(?:-lock)?\.json|tsconfig(?:\.[\w-]+)?\.json|requirements\.txt|peyton\.test-profile\.json|\.gitignore|\.editorconfig|yarn\.lock|pnpm-lock\.yaml)$/i;
export const feedbackStepsPath = 'test/peyton-feedback.steps.json';
export const sourceFile = (path, privateApp = false) =>
  !isSensitivePath(path, { extra }) &&
  !/^(?:PROJECT_CONTEXT\.md|AGENTS\.md|.*(?:\.private|\.local)\..*|credentials?\.|(?:credentials?[-_](?:data|store|private|backup)|secrets?|passwords?|tokens?|oauth[-_]?(?:tokens?|secrets?)|client[-_]?secrets?|service[-_]?account|id_rsa)[.-].*)$/i.test(
    path.split('/').at(-1)
  ) &&
  path
    .split('/')
    .every(
      part =>
        part && !untrackedNames.has(part) && (!part.startsWith('.') || special.test(part)) && !/[\p{Cc}\\]/u.test(part)
    ) &&
  (formats.test(path) ||
    special.test(path.split('/').at(-1)) ||
    (privateApp === true && (path === feedbackStepsPath || (path.startsWith('web/') && path.endsWith('.svg')))));

export async function privateValues(dataDir) {
  const values = [];
  function collect(obj) {
    for (const [key, value] of Object.entries(obj)) {
      if (typeof value === 'string' && /token|password|credential|secret|api.?key/i.test(key) && value.length >= 12)
        values.push(value, encodeURIComponent(value), Buffer.from(value).toString('base64'));
      else if (value && typeof value === 'object') collect(value);
    }
  }
  collect(process.env);
  try {
    collect(JSON.parse(await readFile(join(dataDir, 'connections.private.json'), 'utf8')));
  } catch (e) {
    if (e.code !== 'ENOENT') throw fail('Could not check the local credential settings.', 409);
  }
  return values;
}

// Use a clean Git directory to evaluate ignore rules. Existing indexes and
// .git/info/exclude (including the legacy managed wildcard) are never read.
export async function filterIgnored(folder, files) {
  if (![...files.keys()].some(path => path.split('/').at(-1) === '.gitignore')) return;
  const temp = await mkdtemp(join(tmpdir(), 'peyton-ignore-'));
  try {
    await program('/usr/bin/git', ['init', '--template=', '.'], temp);
    const names = [...files.keys()];
    for (let i = 0; i < names.length; i += 100) {
      const ignored = await program(
        '/usr/bin/git',
        [
          '--git-dir=' + join(temp, '.git'),
          '--work-tree=' + folder,
          '-c',
          'core.quotePath=false',
          'check-ignore',
          '--no-index',
          '--',
          ...names.slice(i, i + 100)
        ],
        folder
      ).catch(e => {
        if (e.code === 1) return '';
        throw fail('Unable to verify ignore rules. No files committed.', 409);
      });
      for (const path of ignored.split('\n').filter(Boolean)) {
        if (!files.delete(path)) throw fail('Ambiguous ignored file. Check source names before syncing.', 409);
      }
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

// Hash exactly the bytes to be committed, including modes and deletions. Never
// stage by walking a project with Git, or reconstruct a path from worker output.
export async function collectSource(folder, dataDir, { hostedTestInputs = false, feedbackSteps = false } = {}) {
  if ((await realpath(folder)) !== folder) throw fail('Project folder changed.', 409);
  const values = dataDir === null ? [] : await privateValues(dataDir);
  const files = new Map();
  let total = 0,
    excluded = 0;
  async function walk(dir, base = '') {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const name = entry.name,
        key = base + name,
        full = join(dir, name);
      if (
        untrackedNames.has(name) ||
        isSensitivePath(key, { extra }) ||
        entry.isSymbolicLink() ||
        name.includes('\\') ||
        /\p{Cc}/u.test(name)
      )
        continue;
      if (entry.isDirectory()) {
        if ((await realpath(full)) !== full) throw fail('Project path changed while scanning.', 409);
        if (!name.startsWith('.') && !/\.(?:app|bundle|framework|xcarchive)$/i.test(name)) await walk(full, key + '/');
        continue;
      }
      // Isolated project tests can depend on the browser journey and record
      // schema. Keep these out of the default Git and export allowlists.
      const fixture = hostedTestInputs && (key === 'peyton.browser.json' || key === 'web/peyton.records.json');
      if (!entry.isFile() || (!sourceFile(key, feedbackSteps && key === feedbackStepsPath) && !fixture)) {
        excluded++;
        continue;
      }
      if (key.includes('@') || key.includes('"') || key.trim() !== key)
        throw fail('Review personal or unusual source filenames before sharing.', 409);
      const info = await lstat(full);
      if (
        !info.isFile() ||
        info.nlink !== 1 ||
        (await realpath(full)) !== full ||
        info.size > 4 * 1024 * 1024 ||
        (total += info.size) > 64 * 1024 * 1024 ||
        files.size >= 5000
      )
        throw fail('Unsafe or oversized source. Review the project before saving.', 409);
      const bytes = await readFile(full);
      const text = bytes.toString('utf8');
      const inspected = /(?:^|\/)(?:test[_-]|.*[._-](?:test|spec)\.)/i.test(key)
        ? text.replace(
            /\bpassword\s*=\s*(['"])(?:abcdefghijklmnop|(?:fixture|synthetic)-password|(?:[a-z0-9]*private[a-z0-9]*test[a-z0-9]*|[a-z0-9]*test[a-z0-9]*private[a-z0-9]*))\1/gi,
            ''
          )
        : text;
      if (
        text.includes('\0') ||
        text.includes('\uFFFD') ||
        values.some(v => text.includes(v)) ||
        /-----BEGIN [^\n]*PRIVATE KEY-----|(?:sk-|GOCSPX-|gh[pousr]_|ya29\.|github_pat_)[\w-]{18,}|(?:password|client_secret|api[_-]?key|access_token)\s*[:=]\s*["'][^"'\s]{16,}["']|^From: .+@.+\r?\n|\/Users\/[^/\s]+\/|[\w.+-]+@(?![\w.-]*\.(?:test|invalid)\b(?!\.[a-z0-9])|(?:[\w.-]+\.)?example\.(?:com|org|net)\b(?!\.[a-z0-9]))[\w.-]+\.[a-z]{2,}\b/im.test(
          inspected
        )
      )
        throw fail(
          'Source held for a possible credential, personal detail or non-text file. Review ' + key + ' locally.',
          409
        );
      files.set(key, { bytes, mode: info.mode & 0o111 ? 0o755 : 0o644, hash: digest(bytes) });
    }
  }
  await walk(folder);
  await filterIgnored(folder, files);
  const hash = digest(JSON.stringify([...files].map(([key, f]) => [key, f.mode, f.hash])));
  return { files, hash, excluded };
}

const env = {
  PATH: '/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin',
  HOME: homedir(),
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
  GIT_NO_REPLACE_OBJECTS: '1',
  GIT_AUTHOR_NAME: 'Peyton',
  GIT_AUTHOR_EMAIL: 'peyton@localhost',
  GIT_COMMITTER_NAME: 'Peyton',
  GIT_COMMITTER_EMAIL: 'peyton@localhost',
  GH_PROMPT_DISABLED: '1',
  GH_HOST: 'github.com'
};
export async function program(bin, args, cwd, extraEnv = {}) {
  const { stdout } = await exec(bin, args, {
    cwd,
    env: { ...env, ...extraEnv },
    maxBuffer: 12 * 1024 * 1024,
    timeout: 30000
  });
  return args.includes('check-ignore') ? stdout : stdout.trim();
}
export async function executable(paths) {
  for (const path of paths)
    try {
      await access(path, 1);
      return path;
    } catch {}
  return '';
}
export async function scanSource(root, folder, history = false) {
  const bin = await executable([
    '/opt/homebrew/bin/gitleaks',
    '/usr/local/bin/gitleaks',
    join(homedir(), '.local/bin/gitleaks'),
    join(import.meta.dirname, '../.cache/tools/gitleaks')
  ]);
  if (!bin) throw fail('Install Gitleaks to scan the source before committing.', 409);
  const config = join(root, 'scan.toml');
  await writeFile(config, '[extend]\nuseDefault = true\n', { mode: 0o600 });
  try {
    await program(
      bin,
      [
        ...(history ? ['git', '.', '--log-opts=--all'] : ['dir', folder]),
        '--config',
        config,
        '--gitleaks-ignore-path',
        '/dev/null',
        '--ignore-gitleaks-allow',
        '--redact=100',
        '--no-banner'
      ],
      root
    );
  } catch {
    throw fail('Secret scan failed or flagged content. Sharing is on hold.', 409);
  }
}

export async function repository(dataDir, id) {
  if (!/^[a-zA-Z0-9-]+$/.test(id)) throw fail('Invalid project identifier.', 409);
  const base = join(await realpath(dataDir), 'source-control');
  for (const path of [base, join(base, id)]) {
    await mkdir(path, { mode: 0o700 }).catch(e => {
      if (e.code !== 'EEXIST') throw e;
    });
    if ((await realpath(path)) !== path) throw fail('Unsafe source history folder.', 409);
  }
  const root = join(base, id);
  const git = (...args) =>
    program(
      '/usr/bin/git',
      [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'core.attributesFile=/dev/null',
        ...args
      ],
      root
    );
  try {
    await access(join(root, '.git'));
  } catch {
    await git('init', '--initial-branch=main', '--template=', '.');
  }
  const keys = (await git('config', '--local', '--no-includes', '--name-only', '--list')).split('\n');
  if (
    (await realpath(join(root, '.git'))) !== join(root, '.git') ||
    (await git('rev-parse', '--show-toplevel')) !== root ||
    keys.some(
      k =>
        !/^core\.(?:repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|symlinks)$/.test(
          k
        )
    )
  )
    throw fail('Unexpected repository configuration. Check local source history.', 409);
  async function refs() {
    const lines = await git('for-each-ref', '--format=%(refname:strip=2) %(objectname)', 'refs/heads');
    return Object.fromEntries(
      lines
        .split('\n')
        .filter(Boolean)
        .map(line => line.split(' '))
    );
  }
  async function tree(snapshot) {
    const dir = await mkdtemp(join(root, 'stage-')),
      index = join(root, 'index-' + randomUUID());
    try {
      for (const [name, file] of snapshot.files) {
        const full = join(dir, name);
        await mkdir(dirname(full), { recursive: true });
        await writeFile(full, file.bytes, { flag: 'wx', mode: file.mode });
      }
      await scanSource(root, dir);
      const stage = (...args) =>
        program(
          '/usr/bin/git',
          [
            '--git-dir=' + join(root, '.git'),
            '--work-tree=' + dir,
            '-c',
            'core.hooksPath=/dev/null',
            '-c',
            'core.autocrlf=false',
            ...args
          ],
          dir,
          { GIT_INDEX_FILE: index }
        );
      await stage('read-tree', '--empty');
      if (snapshot.files.size) await stage('add', '--force', '--all', '--', '.');
      return await stage('write-tree');
    } finally {
      await rm(dir, { recursive: true, force: true });
      await rm(index, { force: true });
    }
  }
  async function commit(branch, snapshot, message, parents = []) {
    const heads = await refs(),
      old = heads[branch],
      parent = old || heads.workspace || heads.main;
    const oid = await tree(snapshot);
    if (old && !parents.length && (await git('rev-parse', old + '^{tree}')) === oid) return old;
    const from = [...new Set([parent, ...parents].filter(Boolean))];
    const sha = await git('commit-tree', oid, ...from.flatMap(p => ['-p', p]), '-m', message + ' [skip ci]');
    await git('update-ref', 'refs/heads/' + branch, sha, old || '0'.repeat(40));
    return sha;
  }
  async function history() {
    const rows = await git('log', '--branches', '--date-order', '-60', '--format=%H%x09%aI%x09%s');
    return rows
      .split('\n')
      .filter(Boolean)
      .map(line => {
        const [sha, at, subject] = line.split('\t');
        return { sha, at, subject: subject.replace(' [skip ci]', '') };
      });
  }
  return { root, git, refs, tree, commit, history };
}
