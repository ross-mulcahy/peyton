import { readFile, readdir, writeFile, rename, open, unlink } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
export async function releaseSource(root) {
  const files = ['package.json', 'server.mjs'];
  try {
    await readFile(join(root, 'package-lock.json'));
    files.push('package-lock.json');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const walk = async directory => {
    for (const entry of (await readdir(join(root, directory), { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name)
    )) {
      const path = `${directory}/${entry.name}`;
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) files.push(path);
    }
  };
  for (const directory of ['lib', 'public', 'scripts']) await walk(directory);
  try {
    await walk('skills');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const hash = createHash('sha256');
  for (const file of files.sort()) {
    hash.update(file + '\0');
    hash.update(await readFile(join(root, file)));
    hash.update('\0');
  }
  const sourceSha256 = hash.digest('hex');
  return { sourceSha256, files };
}
export async function updateBuild(root, clock = () => new Date()) {
  const lockPath = join(root, '.build-update.lock');
  const lock = await open(lockPath, 'wx', 0o600);
  try {
    const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
    let previous = /** @type {{ version?: string, build: number, builtAt?: string, sourceSha256?: string }} */ ({
        build: 0
      }),
      history = [];
    try {
      previous = JSON.parse(await readFile(join(root, 'build-info.json'), 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (!Number.isSafeInteger(previous.build) || previous.build < 0) throw Error('Invalid previous build number.');
    try {
      history = JSON.parse(await readFile(join(root, 'build-history.json'), 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const { sourceSha256 } = await releaseSource(root);
    if (previous.sourceSha256 === sourceSha256 && previous.version === version) return { ...previous, unchanged: true };
    const info = {
      version,
      build: Math.max(previous.build, ...history.map(item => item.build || 0)) + 1,
      builtAt: clock().toISOString(),
      sourceSha256
    };
    // Write history first; if interrupted, the next build skips its allocated number.
    await writeFile(join(root, 'build-history.json.tmp'), JSON.stringify([...history, info], null, 2) + '\n');
    await rename(join(root, 'build-history.json.tmp'), join(root, 'build-history.json'));
    await writeFile(join(root, 'build-info.json.tmp'), JSON.stringify(info, null, 2) + '\n');
    await rename(join(root, 'build-info.json.tmp'), join(root, 'build-info.json'));
    return info;
  } finally {
    await lock.close();
    await unlink(lockPath);
  }
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1])
  console.log(JSON.stringify(await updateBuild(dirname(dirname(fileURLToPath(import.meta.url)))), null, 2));
