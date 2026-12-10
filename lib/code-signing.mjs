import { spawn } from 'node:child_process';
import { cp, lstat, readdir, readFile, readlink, realpath, rename, rm, mkdir, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { homedir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { fail, text, now } from './store.mjs';

// Optional code signing after Peyton's checks (docs/design/post-check-signing.md).
// Peyton itself signs a copy of one configured .app bundle with one Apple
// Development identity the owner approved for the project. Only /usr/bin/codesign
// and /usr/bin/security run outside the sandbox, with arguments built here.
// The signed copy lives in Peyton's own workspace, never in the project folder.

const sha256 = value => createHash('sha256').update(value).digest('hex');
export const allowedIdentityPrefix = 'Apple Development: ';
export const riskyEntitlementKeys = [
  'com.apple.security.get-task-allow',
  'com.apple.security.cs.disable-library-validation',
  'com.apple.security.cs.allow-unsigned-executable-memory',
  'com.apple.security.cs.allow-dyld-environment-variables',
  'com.apple.security.cs.disable-executable-page-protection',
  'com.apple.security.cs.debugger',
  'com.apple.security.cs.allow-jit'
];
const limits = { files: 50_000, bytes: 2 * 1024 ** 3, entitlementsBytes: 64 * 1024 };

/** @typedef {(file: string, args: string[], options?: { signal?: AbortSignal, timeoutSeconds?: number }) => Promise<{ code: number | null, output: string }>} ToolExec */

/**
 * Runs a fixed system tool without a shell, with a minimal environment.
 * @type {ToolExec}
 */
export function systemTool(file, args, { signal, timeoutSeconds = 120 } = {}) {
  if (!['/usr/bin/codesign', '/usr/bin/security'].includes(file)) throw Error('Only codesign and security may run.');
  return new Promise(resolveResult => {
    const child = spawn(file, args, {
      env: { PATH: '/usr/bin:/bin', HOME: homedir(), LANG: 'en_US.UTF-8' },
      stdio: ['ignore', 'pipe', 'pipe'],
      signal
    });
    let output = '';
    const append = chunk => (output = (output + chunk.toString()).slice(-40000));
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutSeconds * 1000);
    child.on('error', error => {
      clearTimeout(timer);
      resolveResult({ code: null, output: output + error.message });
    });
    child.on('close', code => {
      clearTimeout(timer);
      resolveResult({ code, output });
    });
  });
}

// `security find-identity -v -p codesigning` lines: `  1) <SHA-1> "<name>"`.
export function parseIdentities(output) {
  const found = [];
  for (const line of String(output).split('\n')) {
    const match = line.match(/^\s*\d+\)\s+([0-9A-F]{40})\s+"(.+)"\s*$/);
    if (match && match[2].startsWith(allowedIdentityPrefix) && !found.some(item => item.sha1 === match[1]))
      found.push({ sha1: match[1], name: match[2] });
  }
  return found;
}
/** @param {{ exec?: ToolExec }} [options] */
export async function listIdentities({ exec = systemTool } = {}) {
  if (process.platform !== 'darwin' && exec === systemTool) return [];
  const result = await exec('/usr/bin/security', ['find-identity', '-v', '-p', 'codesigning'], {
    timeoutSeconds: 30
  });
  return result.code === 0 ? parseIdentities(result.output) : [];
}

export function riskyEntitlements(plist) {
  return riskyEntitlementKeys.filter(key => plist.includes(`<key>${key}</key>`));
}

function bundlePath(value) {
  const path = text(value, 'App bundle', 500, true).replace(/\/+$/, '');
  if (isAbsolute(path) || path.split('/').includes('..') || !path.endsWith('.app'))
    throw fail('Name a project-relative .app bundle.');
  return path;
}
function entitlementsPath(value) {
  if (value === undefined || value === null || value === '') return '';
  const path = text(value, 'Entitlements file', 500, true);
  if (isAbsolute(path) || path.split('/').includes('..') || !/\.(?:entitlements|plist)$/.test(path))
    throw fail('Name a project-relative .entitlements or .plist file.');
  return path;
}
async function inside(root, path) {
  const full = resolve(root, path);
  const actual = await realpath(full);
  const rel = relative(root, actual);
  if (!rel || rel.startsWith('..') || isAbsolute(rel) || full !== actual)
    throw fail('Signing paths must stay within the project without symlinks.');
  return actual;
}
async function readEntitlements(root, path) {
  if (!path) return { text: '', sha256: '' };
  const file = await inside(root, path);
  const info = await stat(file);
  if (!info.isFile() || info.size > limits.entitlementsBytes) throw fail('The entitlements file must be under 64 KB.');
  const content = await readFile(file, 'utf8');
  return { text: content, sha256: sha256(content) };
}

// What the owner is about to approve: the identity's full name, the bundle and
// the entitlements hash and risky keys. Nothing is saved.
/** @param {any} project @param {any} input @param {{ exec?: ToolExec }} [options] */
export async function previewSigning(project, input, { exec } = {}) {
  if (!project.path) throw fail('Choose a project folder first.');
  const root = await realpath(project.path);
  const identity = (await listIdentities(exec ? { exec } : {})).find(
    item => item.sha1 === String(input.identitySha1 ?? '')
  );
  if (!identity) throw fail('Choose an Apple Development identity from your keychain.');
  const bundle = bundlePath(input.bundle);
  const entitlements = entitlementsPath(input.entitlements);
  const { text: plist, sha256: entitlementsSha256 } = await readEntitlements(root, entitlements);
  return {
    identitySha1: identity.sha1,
    identityName: identity.name,
    bundle,
    entitlements,
    entitlementsSha256,
    riskyEntitlements: riskyEntitlements(plist),
    command: signArgs(identity.sha1, entitlements ? join('<project>', entitlements) : '', `<copy of ${bundle}>`)
  };
}
/** @param {any} project @param {any} input @param {{ exec?: ToolExec }} [options] */
export async function approveSigning(project, input, options) {
  if (input.approve !== true) throw fail('Explicitly approve this signing identity and bundle.');
  const preview = await previewSigning(project, input, options);
  if (String(input.entitlementsSha256 ?? '') !== preview.entitlementsSha256)
    throw fail('The entitlements file changed since you reviewed it. Review again.', 409);
  const { command, ...settings } = preview;
  return { ...settings, projectPath: project.path, status: 'approved', approvedAt: now(), approvedBy: 'owner' };
}
export const activeSigning = project =>
  project?.signing?.status === 'approved' && project.signing.projectPath === (project.path || '')
    ? project.signing
    : null;

const signArgs = (sha1, entitlements, target) => [
  '--force',
  '--sign',
  sha1,
  '--options',
  'runtime',
  '--timestamp=none',
  ...(entitlements ? ['--entitlements', entitlements] : []),
  target
];

// Every entry of the bundle, sorted, with symlinks that must stay inside it.
async function bundleTree(top) {
  const entries = [];
  let bytes = 0;
  const walk = async dir => {
    for (const name of (await readdir(dir)).sort()) {
      const full = join(dir, name),
        rel = relative(top, full),
        info = await lstat(full);
      if (entries.length >= limits.files) throw fail('The app bundle has too many files to sign.');
      if (info.isSymbolicLink()) {
        const link = await readlink(full);
        const target = resolve(dirname(full), link);
        if (isAbsolute(link) || relative(top, target).startsWith('..'))
          throw fail(`The app bundle has a symlink that leaves it: ${rel}`);
        entries.push([rel, 'link', link]);
      } else if (info.isDirectory()) {
        entries.push([rel, 'dir']);
        await walk(full);
      } else if (info.isFile()) {
        bytes += info.size;
        if (bytes > limits.bytes) throw fail('The app bundle is over 2 GB.');
        entries.push([rel, 'file', sha256(await readFile(full))]);
      } else throw fail(`The app bundle has a special file: ${rel}`);
    }
  };
  await walk(top);
  return { sha256: sha256(JSON.stringify(entries)), files: entries.filter(e => e[1] === 'file').length };
}

/**
 * Signs a copy of the approved bundle into keepDirectory (Peyton's workspace),
 * verifies it, and puts a second copy in the sandboxed test output for the
 * native smoke test. Returns the check record and the smoke copy's path.
 * @param {{ root: string, project: any, output: string, keepDirectory: string, signal: AbortSignal, onEvent: Function, exec?: ToolExec }} options
 */
export async function signAfterChecks({ root, project, output, keepDirectory, signal, onEvent, exec = systemTool }) {
  const signing = activeSigning(project);
  const check = {
    name: 'Code signing',
    kind: 'code-signing',
    passed: false,
    identityName: signing.identityName,
    identitySha1: signing.identitySha1,
    bundle: signing.bundle
  };
  const failed = error => ({ check: { ...check, error }, smokeCopy: null, log: '' });
  if (!(await listIdentities({ exec })).some(item => item.sha1 === signing.identitySha1))
    return failed('The approved signing identity is no longer in your keychain. Review signing in Edit project.');
  const entitlements = await readEntitlements(root, signing.entitlements);
  if (entitlements.sha256 !== signing.entitlementsSha256)
    return failed(
      'The entitlements file changed since you approved signing. Review and approve it again in Edit project.'
    );
  const source = await inside(root, signing.bundle);
  if (!(await stat(source)).isDirectory()) return failed(`${signing.bundle} is not an app bundle.`);
  const before = await bundleTree(source);
  const name = basename(signing.bundle);
  const staging = join(keepDirectory + '.staging-' + randomUUID());
  await mkdir(staging, { recursive: true, mode: 0o700 });
  try {
    const copy = join(staging, name);
    await cp(source, copy, { recursive: true, verbatimSymlinks: true, errorOnExist: true });
    if ((await bundleTree(copy)).sha256 !== before.sha256) return failed('The app bundle changed while it was copied.');
    let entitlementsFile = '';
    if (signing.entitlements) {
      entitlementsFile = join(staging, 'signing.entitlements');
      await cp(await inside(root, signing.entitlements), entitlementsFile);
    }
    onEvent({ type: 'test_command', text: `Code signing (outside the sandbox): ${name} as ${signing.identityName}` });
    const signed = await exec('/usr/bin/codesign', signArgs(signing.identitySha1, entitlementsFile, copy), { signal });
    let log = `$ codesign --sign ${signing.identitySha1} ${name}\n${signed.output}\n`;
    if (signed.code !== 0) return { ...failed(`codesign exited with ${signed.code}; see signing.log.`), log };
    const verified = await exec('/usr/bin/codesign', ['--verify', '--strict', '--deep', copy], { signal });
    log += `$ codesign --verify --strict --deep\n${verified.output}\n`;
    if (verified.code !== 0) return { ...failed('The signed copy did not verify; see signing.log.'), log };
    const details = await exec('/usr/bin/codesign', ['-dv', '--verbose=2', copy], { signal });
    log += `$ codesign -dv\n${details.output}\n`;
    const cdhash = details.output.match(/^CDHash=([0-9a-f]+)/m)?.[1] ?? '';
    const authority = details.output.match(/^Authority=(.+)$/m)?.[1] ?? '';
    // Keep only the latest signed copy per project, swapped in whole.
    await rm(keepDirectory, { recursive: true, force: true });
    await rename(staging, keepDirectory);
    const kept = join(keepDirectory, name);
    const smokeCopy = join(output, 'signed', name);
    await mkdir(dirname(smokeCopy), { recursive: true, mode: 0o700 });
    await cp(kept, smokeCopy, { recursive: true, verbatimSymlinks: true });
    return {
      check: {
        ...check,
        passed: true,
        bundleSha256: before.sha256,
        files: before.files,
        cdhash,
        authority,
        signedPath: kept,
        error: ''
      },
      smokeCopy,
      log
    };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
