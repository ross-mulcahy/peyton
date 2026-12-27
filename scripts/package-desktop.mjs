import { requirePassingEvaluations } from './prompt-eval-state.mjs';
import { readFile, writeFile, mkdir, cp, rm, rename, chmod, access } from 'node:fs/promises';
import { execFile as execCallback } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { updateBuild } from './update-build.mjs';
const exec = promisify(execCallback);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
export const nodeVersion = '26.13.1';
const xml = value =>
  String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);
async function cachedDownload(url, path) {
  try {
    await access(path);
    return;
  } catch {}
  const response = await fetch(url);
  if (!response.ok) throw Error(`Official Node download failed (${response.status}).`);
  await writeFile(path + '.partial', Buffer.from(await response.arrayBuffer()));
  await rename(path + '.partial', path);
}
export async function packageDesktop({ dataDir = join(root, 'data') } = {}) {
  if (process.platform !== 'darwin' || !['arm64', 'x64'].includes(process.arch))
    throw Error('Package the native app on the target Mac architecture.');
  const release = await updateBuild(root);
  await requirePassingEvaluations(root, release);
  const cache = join(root, '.cache', 'desktop');
  await mkdir(cache, { recursive: true });
  const platform = `node-v${nodeVersion}-darwin-${process.arch}`;
  const archive = `${platform}.tar.gz`;
  const archivePath = join(cache, archive),
    sumsPath = join(cache, `SHASUMS256-v${nodeVersion}.txt`);
  await cachedDownload(`https://nodejs.org/dist/v${nodeVersion}/${archive}`, archivePath);
  await cachedDownload(`https://nodejs.org/dist/v${nodeVersion}/SHASUMS256.txt`, sumsPath);
  const entry = (await readFile(sumsPath, 'utf8'))
    .split('\n')
    .map(line => line.trim().split(/\s+/))
    .find(row => row[1] === archive);
  const hash = createHash('sha256')
    .update(await readFile(archivePath))
    .digest('hex');
  if (!entry || hash !== entry[0])
    throw Error('Official Node archive checksum mismatch. Delete the cached archive and retry.');
  const extracted = join(cache, platform);
  await rm(extracted, { recursive: true, force: true });
  await exec('/usr/bin/tar', ['-xzf', archivePath, '-C', cache]);
  const dependencies = (await exec('/usr/bin/otool', ['-L', join(extracted, 'bin/node')])).stdout
    .split('\n')
    .slice(1)
    .map(l => l.trim().split(' ')[0])
    .filter(Boolean);
  if (dependencies.some(path => !path.startsWith('/usr/lib/') && !path.startsWith('/System/Library/')))
    throw Error('Node runtime has external non-system dependencies; refusing an incomplete bundle.');
  const dist = join(root, 'dist');
  await mkdir(dist, { recursive: true });
  const stage = join(dist, '.Peyton-staging.app');
  await rm(stage, { recursive: true, force: true });
  const contents = join(stage, 'Contents'),
    resources = join(contents, 'Resources'),
    app = join(resources, 'app');
  await mkdir(join(contents, 'MacOS'), { recursive: true });
  await mkdir(app, { recursive: true });
  for (const path of [
    'server.mjs',
    'lib',
    'public',
    'scripts',
    'skills',
    'package.json',
    'package-lock.json',
    'build-info.json',
    'build-history.json',
    'README.md',
    'LICENSE',
    'docs'
  ])
    await cp(join(root, path), join(app, path), { recursive: true });
  for (const name of ['acorn', 'playwright-core'])
    await cp(join(root, 'node_modules', name), join(app, 'node_modules', name), { recursive: true });
  await mkdir(join(resources, 'node', 'bin'), { recursive: true });
  await cp(join(extracted, 'bin/node'), join(resources, 'node/bin/node'));
  await chmod(join(resources, 'node/bin/node'), 0o755);
  await cp(join(extracted, 'LICENSE'), join(resources, 'node/LICENSE'));
  await writeFile(
    join(resources, 'runtime-provenance.json'),
    JSON.stringify(
      {
        nodeVersion,
        architecture: process.arch,
        archive,
        sha256: hash,
        source: `https://nodejs.org/dist/v${nodeVersion}/`
      },
      null,
      2
    ) + '\n'
  );
  await writeFile(
    join(resources, 'desktop-defaults.json'),
    JSON.stringify(
      { dataDirectory: resolve(dataDir), environmentFile: join(dirname(resolve(dataDir)), '.env'), port: 4310 },
      null,
      2
    ) + '\n'
  );
  const env = {
    ...process.env,
    CLANG_MODULE_CACHE_PATH: join(cache, 'module-cache'),
    SWIFT_MODULECACHE_PATH: join(cache, 'module-cache')
  };
  await exec(
    '/usr/bin/swiftc',
    [
      '-swift-version',
      '5',
      '-parse-as-library',
      '-target',
      `${process.arch === 'arm64' ? 'arm64' : 'x86_64'}-apple-macos14.0`,
      '-O',
      '-framework',
      'AppKit',
      '-framework',
      'WebKit',
      '-framework',
      'UserNotifications',
      join(root, 'scripts/desktop/Peyton.swift'),
      '-o',
      join(contents, 'MacOS/Peyton')
    ],
    { env, maxBuffer: 2_000_000 }
  );
  const iconset = join(cache, 'Peyton.iconset');
  await rm(iconset, { recursive: true, force: true });
  await exec('/usr/bin/swift', [join(root, 'scripts/desktop/Icon.swift'), iconset], { env, maxBuffer: 1_000_000 });
  await exec('/usr/bin/iconutil', ['-c', 'icns', iconset, '-o', join(resources, 'Peyton.icns')]);
  const plist = {
    CFBundleExecutable: 'Peyton',
    CFBundleIdentifier: 'local.peyton.desktop',
    CFBundleName: 'Peyton',
    CFBundleDisplayName: 'Peyton',
    CFBundlePackageType: 'APPL',
    CFBundleShortVersionString: release.version,
    CFBundleVersion: String(release.build),
    CFBundleIconFile: 'Peyton.icns',
    NSPrincipalClass: 'NSApplication',
    LSMinimumSystemVersion: '14.0',
    NSHumanReadableCopyright: 'Peyton · Personal local application'
  };
  const body = Object.entries(plist)
    .map(([key, value]) => `<key>${xml(key)}</key><string>${xml(value)}</string>`)
    .join('\n');
  await writeFile(
    join(contents, 'Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>${body}<key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict></dict></plist>\n`
  );
  await exec('/usr/bin/codesign', ['--force', '--sign', '-', join(resources, 'node/bin/node')]);
  await exec('/usr/bin/codesign', ['--force', '--sign', '-', stage]);
  await exec('/usr/bin/codesign', ['--verify', '--deep', '--strict', stage]);
  const target = join(dist, 'Peyton.app'),
    previous = join(dist, 'Peyton-previous.app');
  await rm(previous, { recursive: true, force: true });
  try {
    await rename(target, previous);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  await rename(stage, target);
  const zip = join(dist, `Peyton-${release.version}-build-${release.build}-${process.arch}.zip`);
  await exec('/usr/bin/ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', target, zip]);
  return {
    app: target,
    zip,
    version: release.version,
    build: release.build,
    nodeVersion,
    dataDirectory: resolve(dataDir)
  };
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  console.log(JSON.stringify(await packageDesktop(), null, 2));
