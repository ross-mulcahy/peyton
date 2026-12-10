import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat, readFile, writeFile, realpath } from 'node:fs/promises';
import { join, relative, isAbsolute, resolve } from 'node:path';
const exec = promisify(execFile);
const source = path =>
  /\.(?:swift|py|mjs|js|ts|tsx|jsx|css|html|md|sh)$/i.test(path) ||
  /^(?:package(?:-lock)?\.json|peyton\.test-profile\.json|\.gitignore)$/.test(path);
const sensitive = path =>
  path
    .split('/')
    .some(s =>
      /^(?:\.git|\.env(?:\..*)?|\.ssh|\.aws|\.codex|node_modules|build|dist|\.peyton-test-output|credentials?|secrets?|connections\.private\.json)$/i.test(
        s
      )
    );
export const projectGitVersion = 'project-git-v1';
export async function projectSourceCommit(
  project,
  { runId, stage = 'after' } = /** @type {{ runId?: string, stage?: 'before' | 'after' }} */ ({})
) {
  // A ticket's working copy carries a clone of the project's Git metadata; it is
  // recorded when the ticket is applied to the project folder, not here.
  if (project.projectFolder)
    return { status: 'not_configured', message: 'Ticket working copy; no Git operation performed.' };
  if (
    !project.path ||
    project.folderAccess?.mode !== 'read-write' ||
    project.folderAccess.path !== project.path ||
    !project.testProfile?.sources?.length
  )
    return {
      status: 'not_configured',
      message: 'No source manifest and persistent project write grant; no Git operation performed.'
    };
  const root = await realpath(project.path);
  if (root !== project.path)
    return { status: 'deferred', message: 'Project path changed; source commit deferred without blocking execution.' };
  // App-owned Git never inherits hooks, credentials, signing, config or a parent repository.
  const env = {
    PATH: process.env.PATH || '/usr/bin:/bin',
    HOME: root,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Peyton',
    GIT_AUTHOR_EMAIL: 'peyton@localhost',
    GIT_COMMITTER_NAME: 'Peyton',
    GIT_COMMITTER_EMAIL: 'peyton@localhost'
  };
  const git = (...args) =>
    exec(
      '/usr/bin/git',
      [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.attributesFile=/dev/null',
        ...args
      ],
      { cwd: root, env, timeout: 10000, maxBuffer: 100000 }
    );
  try {
    const files = [];
    for (const path of [
      ...new Set([
        ...project.testProfile.sources,
        'README.md',
        'PROJECT_CONTEXT.md',
        'package.json',
        'package-lock.json',
        'peyton.test-profile.json',
        '.gitignore'
      ])
    ].sort()) {
      if (
        typeof path !== 'string' ||
        isAbsolute(path) ||
        path.split('/').includes('..') ||
        sensitive(path) ||
        !source(path)
      )
        continue;
      try {
        const full = resolve(root, path),
          actual = await realpath(full),
          info = await lstat(full);
        if (
          actual !== full ||
          !relative(root, actual) ||
          relative(root, actual).startsWith('..') ||
          !info.isFile() ||
          info.size > 1024 * 1024
        )
          continue;
        const content = await readFile(full, 'utf8');
        if (
          /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|ctx7sk-[A-Za-z0-9_-]{20,}|\bsk-[A-Za-z0-9]{30,}/.test(
            content
          )
        )
          return {
            status: 'deferred',
            message: 'A source file may contain credentials. No source commit was made; execution can continue.'
          };
        files.push(path);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    if (!files.length) return { status: 'not_configured', message: 'No safe declared source files to record.' };
    let metadata;
    try {
      metadata = await lstat(join(root, '.git'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (metadata && (!metadata.isDirectory() || metadata.isSymbolicLink()))
      return {
        status: 'external',
        message:
          'Existing worktree metadata is owned outside this project. Peyton will not modify it; Git is not a worker blocker.'
      };
    if (metadata) {
      try {
        const marker = JSON.parse(await readFile(join(root, '.git', 'peyton-managed.json'), 'utf8'));
        if (marker.version !== projectGitVersion || marker.root !== root) throw Error('Different owner');
      } catch {
        return {
          status: 'external',
          message:
            'Existing repository is user-managed. Peyton will not stage or commit its changes; Git is not a worker blocker.'
        };
      }
      // Do not mix in someone else's staged edits, even in a managed repository.
      if ((await git('diff', '--cached', '--name-only')).stdout.trim())
        return {
          status: 'deferred',
          message: 'Existing staged edits preserved; automatic source commit deferred without blocking the ticket.'
        };
    } else {
      await git('init', '--initial-branch=main', '.');
      await writeFile(join(root, '.git', 'peyton-managed.json'), JSON.stringify({ version: projectGitVersion, root }), {
        mode: 0o600,
        flag: 'wx'
      });
      await writeFile(join(root, '.git', 'info', 'exclude'), '*\n', { mode: 0o600 });
    }
    await git('add', '--force', '--', ...files);
    const changed = (await git('diff', '--cached', '--name-only')).stdout.trim();
    if (changed)
      await git('commit', '--no-verify', '-m', `Peyton source snapshot ${stage}${runId ? ' · ' + runId : ''}`);
    const commit = (await git('rev-parse', 'HEAD')).stdout.trim();
    return {
      status: changed ? 'committed' : 'unchanged',
      commit,
      root,
      files,
      stage,
      runId,
      policyVersion: projectGitVersion,
      message: changed
        ? 'Source-only snapshot committed locally by Peyton. No remote or publishing.'
        : 'Declared source matches the existing local snapshot.'
    };
  } catch {
    return {
      status: 'deferred',
      policyVersion: projectGitVersion,
      message:
        'Local source snapshot could not be committed. Existing files are preserved. Git housekeeping must not block implementation or verification.'
    };
  }
}
