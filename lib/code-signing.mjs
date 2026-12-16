import { spawn } from 'node:child_process';
import { cp, lstat, readdir, readFile, readlink, realpath, rename, rm, mkdir, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { homedir } from 'node:os';
import { createHash, randomUUID, X509Certificate } from 'node:crypto';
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

// Identities Apple issues. Only Apple Development is accepted; the rest
// (Developer ID, distribution, installer) mean trust beyond this Mac.
const appleIssued =
  /^(?:Apple Development|Apple Distribution|Developer ID [A-Za-z]+|Mac Developer|Mac App Distribution|3rd Party Mac Developer [A-Za-z]+|iPhone Developer|iPhone Distribution):/;
const codeSigningUsage = '1.3.6.1.5.5.7.3.3';

// `security find-identity [-v] -p codesigning` lines: `  1) <SHA-1> "<name>"`, with an
// optional trust status such as (CSSMERR_TP_NOT_TRUSTED) when -v is left out.
export function parseIdentities(output) {
  const found = [];
  for (const line of String(output).split('\n')) {
    const match = line.match(/^\s*\d+\)\s+([0-9A-F]{40})\s+"(.+)"(?:\s+\(([A-Z_]+)\))?\s*$/);
    if (match && !found.some(item => item.sha1 === match[1]))
      found.push({ sha1: match[1], name: match[2], status: match[3] ?? '' });
  }
  return found;
}
// A local self-signed certificate: its own issuer, signed by its own key, for code signing.
export function selfSignedCodeSigning(pem, sha1) {
  try {
    const cert = new X509Certificate(pem);
    return (
      cert.fingerprint.replaceAll(':', '') === sha1 &&
      cert.subject === cert.issuer &&
      cert.verify(cert.publicKey) &&
      Array.isArray(cert.keyUsage) &&
      cert.keyUsage.includes(codeSigningUsage)
    );
  } catch {
    return false;
  }
}
const pems = output => String(output).match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];

/**
 * Identities Peyton may sign with: valid Apple Development identities, and
 * local self-signed code-signing certificates (kind 'self-signed'). Nothing
 * else is listed, so nothing else can be approved.
 * @param {{ exec?: ToolExec }} [options]
 */
// Why macOS will not sign with an Apple Development identity that is in the keychain, and what fixes it.
const unusableReasons = {
  CSSMERR_TP_NOT_TRUSTED:
    'macOS cannot build a trust chain for it. Usually Apple’s WWDR G3 intermediate certificate is missing: download AppleWWDRCAG3.cer from apple.com/certificateauthority and open it to add it to the login keychain.',
  CSSMERR_TP_CERT_EXPIRED: 'It has expired. Create a new one in Xcode, Settings, Accounts, Manage Certificates.',
  CSSMERR_TP_CERT_REVOKED: 'It was revoked. Create a new one in Xcode, Settings, Accounts, Manage Certificates.',
  CSSMERR_TP_CERT_NOT_VALID_YET: 'It is not valid yet. Check the Mac’s date and time.'
};
/** Apple Development identities present in the keychain that macOS will not sign with, with the reason. */
export async function listUnusableIdentities({ exec = systemTool } = {}) {
  if (process.platform !== 'darwin' && exec === systemTool) return [];
  const all = await exec('/usr/bin/security', ['find-identity', '-p', 'codesigning'], { timeoutSeconds: 30 });
  const valid = await exec('/usr/bin/security', ['find-identity', '-v', '-p', 'codesigning'], { timeoutSeconds: 30 });
  if (all.code !== 0) return [];
  const validSha = new Set(valid.code === 0 ? parseIdentities(valid.output).map(item => item.sha1) : []);
  return parseIdentities(all.output)
    .filter(item => item.name.startsWith(allowedIdentityPrefix) && !validSha.has(item.sha1))
    .map(item => ({
      sha1: item.sha1,
      name: item.name,
      status: item.status,
      reason:
        unusableReasons[item.status] ??
        `macOS reports it as not valid${item.status ? ` (${item.status})` : ''}. Open Keychain Access to check the certificate.`
    }));
}
export async function listIdentities({ exec = systemTool } = {}) {
  if (process.platform !== 'darwin' && exec === systemTool) return [];
  const all = await exec('/usr/bin/security', ['find-identity', '-p', 'codesigning'], { timeoutSeconds: 30 });
  const valid = await exec('/usr/bin/security', ['find-identity', '-v', '-p', 'codesigning'], { timeoutSeconds: 30 });
  if (all.code !== 0 && valid.code !== 0) return [];
  const validSha = new Set(valid.code === 0 ? parseIdentities(valid.output).map(item => item.sha1) : []);
  const found = [];
  for (const identity of parseIdentities(
    `${valid.code === 0 ? valid.output : ''}\n${all.code === 0 ? all.output : ''}`
  )) {
    if (identity.name.startsWith(allowedIdentityPrefix)) {
      if (validSha.has(identity.sha1))
        found.push({ sha1: identity.sha1, name: identity.name, kind: 'apple-development' });
      continue;
    }
    if (appleIssued.test(identity.name)) continue;
    const certs = await exec('/usr/bin/security', ['find-certificate', '-a', '-c', identity.name, '-p'], {
      timeoutSeconds: 30
    });
    if (certs.code === 0 && pems(certs.output).some(pem => selfSignedCodeSigning(pem, identity.sha1)))
      found.push({ sha1: identity.sha1, name: identity.name, kind: 'self-signed' });
  }
  return found;
}

export function riskyEntitlements(plist) {
  return riskyEntitlementKeys.filter(key => plist.includes(`<key>${key}</key>`));
}

function bundlePath(value) {
  if (!value) throw fail('Name the app bundle to sign (bundle is missing), for example build/MyApp.app.');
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
  if (!input.identitySha1)
    throw fail('Choose a signing identity (identitySha1 is missing). Load identities from the keychain first.');
  if (!identity)
    throw fail(
      'That signing identity (identitySha1) is not a usable Apple Development or local self-signed code-signing identity in your keychain.'
    );
  const bundle = bundlePath(input.bundle);
  const entitlements = entitlementsPath(input.entitlements);
  const { text: plist, sha256: entitlementsSha256 } = await readEntitlements(root, entitlements);
  return {
    identitySha1: identity.sha1,
    identityName: identity.name,
    identityKind: identity.kind,
    ...(identity.kind === 'self-signed'
      ? {
          identityNote:
            'Self-signed: trusted only by this Mac. Other Macs, Gatekeeper and Apple services treat the signature as untrusted.'
        }
      : {}),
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
  const { command, identityNote, ...settings } = preview;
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
 * @param {{ root: string, project: any, output: string, keepDirectory: string, signal: AbortSignal, onEvent: Function, exec?: ToolExec, expectedBundle?:string }} options
 */
export async function signAfterChecks({
  root,
  project,
  output,
  keepDirectory,
  signal,
  onEvent,
  exec = systemTool,
  expectedBundle
}) {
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
  if (
    !(await listIdentities({ exec })).some(
      item => item.sha1 === signing.identitySha1 && item.kind === (signing.identityKind ?? 'apple-development')
    )
  )
    return failed('The approved signing identity is no longer in your keychain. Review signing in Edit project.');
  const entitlements = await readEntitlements(root, signing.entitlements);
  if (entitlements.sha256 !== signing.entitlementsSha256)
    return failed(
      'The entitlements file changed since you approved signing. Review and approve it again in Edit project.'
    );
  const source = await inside(root, signing.bundle);
  if (!(await stat(source)).isDirectory()) return failed(`${signing.bundle} is not an app bundle.`);
  const before = await bundleTree(source);
  if (expectedBundle && before.sha256 !== expectedBundle) return failed('The previously checked bundle has changed.');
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
