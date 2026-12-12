import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { HOME_PRIVATE, within } from './folder-access.mjs';
import { isSensitivePath } from './sensitive-paths.mjs';
import { fail } from './store.mjs';

export const MAX_OWNER_FILE_BYTES = 50 * 1024 * 1024;

const canonical = async path => {
  try {
    return await realpath(path);
  } catch {
    return '';
  }
};

/**
 * Checks one owner-supplied file before Peyton records a read-only grant for it:
 * an existing regular file (not a link, not through a linked folder), inside the
 * owner's home or an external volume, outside private and credential locations
 * and outside Peyton's own source and data. Returns its size and SHA-256 so the
 * grant names the exact content the owner allowed.
 * @param {string} path
 * @param {{ home?: string, protectedFolders?: string[] }} [options]
 */
export async function checkOwnerFile(path, { home = homedir(), protectedFolders = [] } = {}) {
  const deny = message => fail(`${message} Peyton did not save any access.`, 400);
  if (typeof path !== 'string' || !path.startsWith('/')) throw deny('Choose one file by its full path.');
  let info;
  try {
    info = await lstat(path);
  } catch {
    throw deny('This file is no longer there.');
  }
  if (info.isSymbolicLink()) throw deny('This is a link to another file. Allow the original file instead.');
  if (!info.isFile()) throw deny('Only a single file can be allowed this way, not a folder.');
  if ((await canonical(path)) !== path)
    throw deny('This path goes through a linked folder. Allow the file at its real location instead.');
  if (info.size > MAX_OWNER_FILE_BYTES) throw deny('This file is larger than 50 MB.');
  const realHome = await canonical(home);
  const inHome = realHome && within(path, realHome) && path !== realHome;
  if (!inHome && !within(path, '/Volumes'))
    throw deny('Only files in your home folder or on an external drive can be allowed this way.');
  if (path.split('/').some(part => part.startsWith('.')) || isSensitivePath(path))
    throw deny('Hidden, credential, key and Git files cannot be allowed this way.');
  if (realHome && HOME_PRIVATE.some(name => within(path, `${realHome}/${name}`)))
    throw deny('Files in private folders such as Library cannot be allowed this way.');
  for (const folder of await Promise.all(protectedFolders.filter(Boolean).map(canonical)))
    if (folder && within(path, folder)) throw deny('Files in Peyton’s own source or data cannot be allowed this way.');
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return { path, size: info.size, sha256: hash.digest('hex') };
}
