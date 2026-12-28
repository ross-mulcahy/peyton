import { releaseSource } from '../update-build.mjs';
import { readBuildInfo } from '../../lib/build-info.mjs';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { mkdir, lstat, realpath } from 'node:fs/promises';

const root = resolve(import.meta.dirname, '../..');
const info = readBuildInfo(root);
const { files, sourceSha256 } = await releaseSource(root);
if (!info.sourceSha256 || info.sourceSha256 !== sourceSha256)
  throw Error('Release fingerprint mismatch. Use a verified build.');
if (process.argv[2] === 'verify') {
  console.log(info.build + '-' + sourceSha256.slice(0, 12));
} else {
  files.push(
    'build-info.json',
    'LICENSE',
    'docs/PROXMOX.md',
    'docs/SELF_HOSTED_APPS.md',
    'docs/RECORD_EVOLUTION.md',
    'docs/DISTRIBUTED.md',
    'docs/INGRESS.md'
  );
  for (const path of files) {
    const absolute = join(root, path);
    if (
      !/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(path) ||
      path.includes('/.') ||
      (await realpath(absolute)) !== absolute ||
      !(await lstat(absolute)).isFile()
    )
      throw Error('Unexpected release file: ' + path);
  }
  await mkdir(join(root, 'dist'), { recursive: true });
  const output = 'dist/peyton-guest-' + info.build + '.tar.gz';
  execFileSync(
    'tar',
    [...(process.platform === 'darwin' ? ['--no-xattrs', '--no-acls', '--no-fflags'] : []), '-czf', output, ...files],
    { cwd: root, env: { ...process.env, COPYFILE_DISABLE: '1' } }
  );
  console.log(output);
}
