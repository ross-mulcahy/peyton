// An operator pins the reviewed runtime, independently of ticket, test and
// build numbers. No file path, shell command or code comes from the manifest.
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, lstatSync } from 'node:fs';
import { readFile, writeFile, mkdir, realpath, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir, arch, homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { nativeCheckPath } from './native-checks.mjs';
import { confined } from './verification.mjs';
import { bundleIdentity } from './live-confirmation.mjs';
import { identify } from './build-comparison.mjs';
import { instrumentBuild } from './inbox-adapter.mjs';

const swift = [
  'App.swift',
  'Composer.swift',
  'SavedAccount.swift',
  'GoogleOAuth.swift',
  'Diagnostics.swift',
  'Logging.swift'
];
const backend = 'mail_backend.py';
const exec = promisify(execFile);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const ensure = ok => {
  if (!ok) throw Error('Mail runtime could not be verified.');
};
export function runtimeRegistration(app, project) {
  if (process.platform !== 'darwin' || !app.dataDir) return;
  try {
    const path = nativeCheckPath(app.dataDir, project.id, 'inbox-runtime');
    if (realpathSync(path) !== path) return;
    for (const name of [dirname(path), path]) {
      const info = lstatSync(name);
      if (
        info.uid !== process.getuid() ||
        (info.mode & 0o077) !== 0 ||
        (name === path && (!info.isFile() || info.nlink !== 1 || info.size > 16384))
      )
        return;
    }
    const bytes = readFileSync(path),
      spec = JSON.parse(bytes.toString());
    if (
      spec.version === 1 &&
      spec.projectId === project.id &&
      spec.path === project.path &&
      spec.signer === project.signing?.identitySha1 &&
      Array.isArray(spec.runtimes) &&
      spec.runtimes.length &&
      spec.runtimes.every(x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x))
    )
      return { digest: sha(bytes), runtimes: spec.runtimes };
  } catch {
    return;
  }
}

export async function runtimeFiles(root) {
  const files = new Map();
  for (const path of [...swift, backend, 'build.sh']) {
    const file = await confined(root, path);
    ensure(lstatSync(file).isFile() && lstatSync(file).size <= 2_000_000);
    files.set(path, await readFile(file));
  }
  return { files, digest: sha(JSON.stringify([...files].map(([path, data]) => [path, sha(data)]))) };
}

// Compile a diagnostic sibling with the verified build's exact Swift inputs,
// backend resource and build number. Never run the worker's executable,
// build script, or Info.plist with access to the saved account.
export async function withBuildProbe(root, project, build, registration, signal, work) {
  ensure(/^\d{1,10}$/.test(build) && /^[a-f0-9]{40}$/i.test(project.signing.identitySha1));
  const { version } = bundleIdentity({ path: root }, project.signing.bundle);
  ensure(/^\d+(?:\.\d+){0,3}$/.test(version));
  const source = await runtimeFiles(root);
  ensure(registration.runtimes.includes(source.digest));
  const resource = await confined(root, 'build/Peyton Mail.app/Contents/Resources/' + backend);
  ensure((await readFile(resource)).equals(source.files.get(backend)));
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'peyton-inbox-build-')));
  try {
    const appPath = join(temp, 'Peyton Mail.app'),
      contents = join(appPath, 'Contents'),
      binary = join(contents, 'MacOS', 'PeytonMail');
    await mkdir(dirname(binary), { recursive: true });
    await mkdir(join(contents, 'Resources'));
    for (const name of swift) {
      const data = source.files.get(name);
      await writeFile(join(temp, name), name === 'App.swift' ? instrumentBuild(data.toString()) : data, { flag: 'wx' });
    }
    await writeFile(join(contents, 'Resources', backend), source.files.get(backend), { flag: 'wx' });
    await writeFile(
      join(contents, 'Info.plist'),
      `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>PeytonMail</string>
<key>CFBundleIdentifier</key><string>local.peyton.mail</string>
<key>CFBundleName</key><string>Peyton Mail</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>${build}</string>
<key>CFBundleShortVersionString</key><string>${version}</string>
</dict></plist>`,
      { flag: 'wx' }
    );
    const options = {
      cwd: temp,
      signal,
      timeout: 150000,
      env: { TMPDIR: temp, HOME: temp, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8' }
    };
    await exec(
      '/usr/bin/xcrun',
      [
        'swiftc',
        '-target',
        (arch() === 'arm64' ? 'arm64' : 'x86_64') + '-apple-macos13.0',
        '-parse-as-library',
        '-module-cache-path',
        join(temp, 'modules'),
        ...swift,
        '-o',
        binary
      ],
      options
    );
    await exec(
      '/usr/bin/codesign',
      ['--force', '--sign', project.signing.identitySha1, '--options', 'runtime', '--timestamp=none', appPath],
      { ...options, env: { ...options.env, HOME: homedir() } }
    );
    const proof = await identify(temp, 'Peyton Mail.app', signal);
    ensure(proof.identifier === 'local.peyton.mail' && proof.build === build);
    return await work({ binary, appPath, proof }, temp, source.digest);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
