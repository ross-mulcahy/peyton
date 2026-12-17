import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fail, now } from './store.mjs';

// A reservation survives failed builds and restarts. The check report still
// has to prove that the configured build system actually emitted this number.
export function reserveBuilds(store, projectId, minimum = 1, count = 1) {
  const id = 'build-sequence:' + projectId;
  const numbers = [minimum - 1];
  for (const row of store.all('local_settings').filter(s => s.projectId === projectId)) {
    if (row.id === id) numbers.push(row.last);
    if (Array.isArray(row.builds)) for (const b of row.builds) numbers.push(b?.build ?? b);
    numbers.push(row.build);
    for (const a of row.receipt?.attempts ?? []) for (const b of a.evidence?.builds ?? []) numbers.push(b.build);
  }
  for (const r of store.where('runs', 'projectId', projectId))
    for (const c of r.report?.checks ?? []) numbers.push(c.nativeBuild);
  const first = numbers.reduce((n, x) => (/^\d{1,9}$/.test(String(x)) ? Math.max(n, Number(x)) : n), 0) + 1;
  if (!Number.isSafeInteger(minimum) || minimum < 1 || ![1, 2].includes(count) || first + count - 1 > 999999999)
    throw fail('Invalid project build range.', 409);
  store.put('local_settings', { id, projectId, last: first + count - 1, at: now() });
  return first;
}

async function counter(root) {
  const dir = join(root, 'build'),
    file = join(dir, 'build-number');
  try {
    if ((await realpath(dir)) !== dir) throw fail('Unsafe build folder.');
    const info = await lstat(file);
    if (!info.isFile() || info.nlink !== 1 || info.size > 32) throw fail('Unsafe build counter.');
    const value = (await readFile(file, 'utf8')).trim();
    if (!/^\d{1,9}$/.test(value)) throw fail('Invalid project build counter.');
    return Number(value);
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

export async function prepareBuild(store, project, root, profile, signal) {
  if (
    !store ||
    !profile.native ||
    project.autonomy !== 'L4' ||
    !project.integration ||
    project.folderAccess?.mode !== 'read-write'
  )
    return;
  const original = store.get('projects', project.id);
  if (!original?.path || original.folderAccess?.path !== original.path || original.folderAccess.mode !== 'read-write')
    return;
  // Only opt into the existing, numeric counter convention. Other build
  // systems retain their own versions and receive a host candidate ID.
  const base = await counter(original.path);
  if (base === null) return;
  const previous = await counter(root);
  const dir = join(root, 'build');
  await mkdir(dir, { recursive: true });
  if ((await realpath(dir)) !== dir) throw fail('Unsafe build folder.');
  signal.throwIfAborted();
  const number = reserveBuilds(store, project.id, Math.max(base, previous ?? 0) + 1);
  const tmp = join(dir, '.sequence-' + randomUUID());
  try {
    await writeFile(tmp, String(number - 1) + '\n', { flag: 'wx', mode: 0o600 });
    signal.throwIfAborted();
    await rename(tmp, join(dir, 'build-number'));
  } finally {
    await rm(tmp, { force: true });
  }
  return number;
}
