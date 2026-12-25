import { lstat, realpath, mkdir, readdir, open, rename, writeFile, unlink } from 'node:fs/promises';
import { constants } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, relative, sep, extname } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { TextDecoder } from 'node:util';
import { fail, text, choice, now, id } from './store.mjs';
import { validateBackup } from './backups.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const MAX_CAPTURE_BYTES = 64 * 1024;
export const defaultDrive = join(homedir(), 'Library', 'Mobile Documents', 'com~apple~CloudDocs');
export const captureTemplate = 'PEYTON-INBOX 1\nworkspace: Personal\nproject: \n\nYour idea goes here.';
export function parseCloudCapture(bytes, filename) {
  if (bytes.length > MAX_CAPTURE_BYTES) throw fail('Idea files must be at most 64 KiB.');
  let raw;
  try {
    raw = new TextDecoder('utf-8', { fatal: true })
      .decode(bytes)
      .replace(/^\uFEFF/, '')
      .replace(/\r\n?/g, '\n');
  } catch {
    throw fail('Use a UTF-8 text or JSON file.');
  }
  let value;
  if (extname(filename).toLowerCase() === '.json') {
    try {
      value = JSON.parse(raw);
    } catch {
      throw fail('JSON is incomplete or invalid; it will be retried.');
    }
    if (!value || Array.isArray(value) || value.format !== 'peyton-inbox' || value.version !== 1)
      throw fail('Use the Peyton Inbox version 1 format.');
  } else {
    const split = raw.indexOf('\n\n');
    if (split < 0 || !raw.startsWith('PEYTON-INBOX 1\n'))
      throw fail('Use the Peyton text template with a blank line before the idea.');
    const lines = raw.slice(0, split).split('\n');
    if (lines.length > 5) throw fail('Too many idea headers.');
    value = { text: raw.slice(split + 2) };
    for (const line of lines.slice(1)) {
      const match = line.match(/^(workspace|project|id):[ \t]*(.*)$/);
      if (!match || Object.hasOwn(value, match[1]))
        throw fail('Use only workspace, project, and optional id headers, once each.');
      value[match[1]] = match[2];
    }
  }
  const workspace = choice(
    typeof value.workspace === 'string' ? value.workspace.trim().toLowerCase() : value.workspace,
    ['work', 'personal'],
    'idea workspace'
  );
  const project = text(value.project ?? '', 'Project name', 100);
  const idea = text(value.text, 'Idea', 8000, true);
  if (value.id !== undefined && !uuid.test(value.id)) throw fail('The optional idea ID must be a UUID.');
  const fingerprint = digest(JSON.stringify({ workspace, project, text: idea }));
  return {
    workspace,
    project,
    text: idea,
    fingerprint,
    key: value.id ? `id:${value.id.toLowerCase()}` : `content:${fingerprint}`
  };
}

export function createICloud({
  store,
  dataDir,
  backups,
  driveRoot = defaultDrive,
  exclusive = operation => operation(),
  canRun = () => true,
  settleMs = 2000,
  intervalMs = 30000
}) {
  let saved = store.all('local_settings').find(row => row.id === 'icloud') ?? {
    id: 'icloud',
    folder: join(driveRoot, 'Peyton'),
    inboxEnabled: false,
    backupsEnabled: false
  };
  let available = false,
    timer,
    tickTask,
    closing = false,
    offset = 0;
  const persist = patch => {
    saved = { ...saved, ...patch };
    store.put('local_settings', saved);
  };
  const status = () => ({
    ...saved,
    error: [saved.error, saved.backupError].filter(Boolean).join(' '),
    available,
    defaultFolder: join(driveRoot, 'Peyton'),
    pollSeconds: intervalMs / 1000,
    running: Boolean(tickTask),
    importedTotal: store.all('captures').filter(c => c.source?.type === 'icloud').length
  });
  async function checkDrive() {
    try {
      const info = await lstat(driveRoot);
      available = info.isDirectory() && !info.isSymbolicLink();
    } catch {
      available = false;
    }
    return available;
  }
  async function folders(folder = saved.folder, create = false) {
    if (!(await checkDrive()))
      throw fail('iCloud Drive is unavailable on this Mac. Enable it in System Settings, then retry.');
    const base = await realpath(driveRoot),
      requested = resolve(text(folder, 'Peyton iCloud folder', 2000, true));
    const part = relative(resolve(driveRoot), requested);
    const target = join(base, part);
    if (!folder.startsWith('/') || !part || part === '..' || part.startsWith(`..${sep}`) || part.startsWith(sep))
      throw fail('Choose a dedicated folder inside iCloud Drive.');
    const check = async path => {
      if (create)
        await mkdir(path, { mode: 0o700 }).catch(error => {
          if (error.code !== 'EEXIST') throw error;
        });
      const info = await lstat(path);
      if (!info.isDirectory() || info.isSymbolicLink() || (await realpath(path)) !== path)
        throw fail('Peyton iCloud folders must be regular folders, without symbolic links.');
    };
    let path = base;
    for (const component of part.split(sep)) {
      path = join(path, component);
      await check(path);
    }
    const result = { root: target };
    for (const name of ['Inbox', 'Processed', 'Backups']) {
      result[name.toLowerCase()] = join(target, name);
      await check(result[name.toLowerCase()]);
    }
    return result;
  }
  async function configure(input) {
    if (typeof input.inboxEnabled !== 'boolean' || typeof input.backupsEnabled !== 'boolean')
      throw fail('Choose whether to enable Inbox import and iCloud backups.');
    return exclusive(async () => {
      const folder = text(input.folder ?? saved.folder, 'Peyton iCloud folder', 2000, true);
      if (input.inboxEnabled || input.backupsEnabled) await folders(folder, true);
      persist({ folder, inboxEnabled: input.inboxEnabled, backupsEnabled: input.backupsEnabled, error: '' });
      return status();
    });
  }
  async function readIdea(path, before) {
    let handle;
    try {
      handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const info = await handle.stat();
      if (!info.isFile() || info.ino !== before.ino || info.dev !== before.dev || info.size > MAX_CAPTURE_BYTES)
        throw fail('Idea file changed, is too large, or is not a regular file.');
      const buffer = Buffer.alloc(MAX_CAPTURE_BYTES + 1);
      let count = 0;
      while (count < buffer.length) {
        const { bytesRead } = await handle.read(buffer, count, buffer.length - count, count);
        if (!bytesRead) break;
        count += bytesRead;
      }
      const after = await handle.stat();
      if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || count !== after.size)
        throw fail('Idea file is still changing; it will be retried.');
      return buffer.subarray(0, count);
    } finally {
      await handle?.close();
    }
  }
  async function scanFiles() {
    if (!saved.inboxEnabled) throw fail('Enable iCloud Inbox import first.');
    const paths = await folders();
    const entries = await readdir(paths.inbox, { withFileTypes: true });
    const candidates = entries
      .filter(entry => !entry.name.startsWith('.') && /\.(txt|json)$/i.test(entry.name))
      .sort((a, b) => a.name.localeCompare(b.name));
    const report = {
      at: now(),
      imported: 0,
      duplicates: 0,
      deferred: entries.filter(entry => entry.name.endsWith('.icloud')).length,
      remaining: Math.max(0, candidates.length - 100),
      errors: []
    };
    const start = candidates.length ? offset % candidates.length : 0;
    const batch = [...candidates.slice(start), ...candidates.slice(0, start)].slice(0, 100);
    offset = start + batch.length;
    const deadline = Date.now() + 10000;
    for (const entry of batch) {
      if (closing || Date.now() > deadline) {
        report.deferred++;
        break;
      }
      const path = join(paths.inbox, entry.name);
      try {
        const before = await lstat(path);
        if (!before.isFile() || before.isSymbolicLink())
          throw fail('Only regular idea files are imported; symbolic links and folders are ignored.');
        if (before.size > MAX_CAPTURE_BYTES) throw fail('Idea files must be at most 64 KiB.');
        if (settleMs > 0 && Date.now() - before.mtimeMs < settleMs) {
          report.deferred++;
          continue;
        }
        // A cloud-only file can take time to download. Do not block the server indefinitely.
        let timeout;
        const bytes = await Promise.race([
          readIdea(path, before),
          new Promise((_, reject) => {
            timeout = setTimeout(
              () => reject(fail('File is not ready locally. In Finder, choose Keep Downloaded, then retry.')),
              5000
            );
          })
        ]).finally(() => clearTimeout(timeout));
        if (closing) break;
        const idea = parseCloudCapture(bytes, entry.name);
        store.atomic(() => {
          const existing = store
            .all('captures', { includeDeleted: true })
            .find(capture => capture.source?.type === 'icloud' && capture.source.key === idea.key);
          if (existing) {
            if (existing.source.fingerprint !== idea.fingerprint)
              throw fail(
                'This idea ID was already imported with different content. Save the edited idea with a new ID.'
              );
            report.duplicates++;
            return;
          }
          store.put('captures', {
            id: id(),
            workspace: idea.workspace,
            intent: 'project',
            proposedProjectName: idea.project,
            projectId: null,
            createdProjectId: null,
            text: idea.text,
            ticketId: null,
            createdAt: now(),
            source: {
              type: 'icloud',
              key: idea.key,
              fingerprint: idea.fingerprint,
              filename: entry.name,
              importedAt: now(),
              projectHint: idea.project,
              warning: ''
            }
          });
          report.imported++;
        });
        // Commit first, then archive. A failed move is safe to retry because the receipt is in SQLite.
        const current = await lstat(path);
        if (
          current.ino !== before.ino ||
          current.dev !== before.dev ||
          current.size !== before.size ||
          current.mtimeMs !== before.mtimeMs
        )
          throw fail('Idea imported, but its source changed before archiving. The source was left in Inbox.');
        await folders();
        await rename(path, join(paths.processed, `${randomUUID()}${extname(entry.name).toLowerCase()}`));
      } catch (error) {
        if (report.errors.length < 20)
          report.errors.push({
            file: entry.name.slice(0, 255),
            message: error.status
              ? error.message
              : 'Could not read or archive this file. Check iCloud download status and folder permissions, then retry.'
          });
      }
    }
    persist({ lastScan: report, error: '' });
    return report;
  }
  const scan = () => exclusive(scanFiles);
  async function copyBackup(meta, bytes) {
    if (!saved.backupsEnabled || closing) return undefined;
    let temp;
    try {
      validateBackup(JSON.parse(bytes));
      const paths = await folders();
      const filename = `peyton-${meta.createdAt.replace(/[:.]/g, '-')}-${meta.id}.peyton-backup.json`;
      temp = join(paths.backups, `.pending-${randomUUID()}`);
      await writeFile(temp, bytes, { mode: 0o600, flag: 'wx', signal: AbortSignal.timeout(10000) });
      await folders();
      await rename(temp, join(paths.backups, filename));
      temp = null;
      const copied = {
        state: 'saved_to_drive',
        id: meta.id,
        at: now(),
        filename,
        message: 'Saved to the local iCloud Drive folder. Check Finder for upload status.'
      };
      persist({ lastBackup: copied, backupError: '' });
      return copied;
    } catch (error) {
      const failed = {
        state: 'failed',
        id: meta.id,
        at: now(),
        message: error.status
          ? error.message
          : 'The local backup is safe, but its iCloud copy failed. Check folder access, disk space, and iCloud status, then retry.'
      };
      persist({ lastBackup: failed, backupError: failed.message });
      return failed;
    } finally {
      if (temp) await unlink(temp).catch(() => {});
    }
  }
  async function backupNow(kind = 'manual') {
    if (!saved.backupsEnabled) throw fail('Enable iCloud backups first.');
    return exclusive(() => backups.save(kind));
  }
  async function tick() {
    if (closing || tickTask || !canRun()) return;
    tickTask = (async () => {
      if (saved.inboxEnabled)
        await scan().catch(error =>
          persist({
            error: error.status
              ? error.message
              : 'iCloud Inbox is unavailable. Check access and download status, then retry.'
          })
        );
      const last = saved.lastBackup?.state === 'saved_to_drive' ? Date.parse(saved.lastBackup.at) : 0;
      if (
        saved.backupsEnabled &&
        canRun() &&
        Date.now() - (last || 0) >= 86400000 &&
        Date.now() - (Date.parse(saved.lastAutoAttemptAt) || 0) >= 900000 &&
        !closing
      ) {
        persist({ lastAutoAttemptAt: now() });
        await backupNow('automatic-icloud').catch(error =>
          persist({
            backupError: error.status ? error.message : 'Automatic backup failed. Create a backup manually to retry.'
          })
        );
      }
    })().finally(() => {
      tickTask = null;
    });
    return tickTask;
  }
  const start = () => {
    if (!timer && !closing) {
      void checkDrive();
      void tick().catch(() => {});
      timer = setInterval(() => {
        void tick().catch(() => {});
      }, intervalMs);
      timer.unref();
    }
  };
  const close = async () => {
    closing = true;
    clearInterval(timer);
    await tickTask;
  };
  return { status, checkDrive, configure, scan, copyBackup, backupNow, tick, start, close };
}
