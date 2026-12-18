import { lstat, mkdir, realpath, rename, rm, mkdtemp } from 'node:fs/promises';
import { join, resolve } from 'node:path';

// Only generated directories inside a validated private copy. Preserve the
// existing ticket's cache outside the worker tree. New clones are disposable.
const locations = [
  'build/module-cache',
  'build/ModuleCache.noindex',
  '.build/module-cache',
  '.build/ModuleCache',
  'DerivedData/ModuleCache.noindex'
];

export async function isolateCompilerCaches(tree, archiveRoot = null) {
  if ((await realpath(tree)) !== resolve(tree))
    throw Error('Working copy path changed before compiler cache preparation.');
  const moved = [];
  let archive;
  for (const location of locations) {
    const [parent, leaf] = location.split('/');
    const folder = join(tree, parent),
      cache = join(folder, leaf);
    const inspect = path =>
      lstat(path).catch(e => {
        if (e.code === 'ENOENT') return null;
        throw e;
      });
    const base = await inspect(folder);
    if (!base) continue;
    if (!base.isDirectory() || (await realpath(folder)) !== folder)
      throw Error('Unsafe generated directory in ticket copy.');
    const info = await inspect(cache);
    if (!info) continue;
    if (!info.isDirectory() || (await realpath(cache)) !== cache) throw Error('Unsafe module cache in ticket copy.');
    if (archiveRoot) {
      if (!archive) {
        await mkdir(archiveRoot, { recursive: true, mode: 0o700 });
        if ((await realpath(archiveRoot)) !== archiveRoot) throw Error('Invalid ticket cache archive.');
        archive = await mkdtemp(join(archiveRoot, 'compiler-cache-'));
      }
      await rename(cache, join(archive, parent + '-' + leaf));
    } else await rm(cache, { recursive: true });
    moved.push(location);
  }
  return moved;
}
