import { mkdir, lstat, open, rename, unlink, chmod } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const enums = new Set(
  'tickets runs queue projects captures trash workspace_policies local_settings notifications queued blocked running paused awaiting_approval completed cancelled pending ready applied dismissed superseded failed interrupted succeeded inbox in_progress review done needs_input execute scope decision verification codex deepseek openrouter anthropic local manual work personal no_change resume reopen revise follow_up ready_for_review clarify approve dismiss GET POST PATCH DELETE PUT Error TypeError SyntaxError EACCES ENOSPC EIO ELOOP ENOTDIR'.split(
    ' '
  )
);
const events = new Set([
  'service.started',
  'service.stopped',
  'state.changed',
  'run.activity',
  'request.finished',
  'request.failed'
]);
const reasons = new Set(
  'missing_answers decision_review manual_phase dependencies paid_approval plan_changed run_failed paused_by_user verification_review phase_review provider_unavailable unknown capacity permission'.split(
    ' '
  )
);
export function diagnosticReason(value = '') {
  const s = String(value).toLowerCase();
  return /capacity|rate.limit|quota/.test(s)
    ? 'capacity'
    : /permission|read.only|write.access/.test(s)
      ? 'permission'
      : /provider|not allowed|not connected/.test(s)
        ? 'provider_unavailable'
        : /question|answer/.test(s)
          ? 'missing_answers'
          : /decision review|decision assessment/.test(s)
            ? 'decision_review'
            : /manual/.test(s)
              ? 'manual_phase'
              : /prerequisite/.test(s)
                ? 'dependencies'
                : /paid|deepseek|openrouter|anthropic/.test(s)
                  ? 'paid_approval'
                  : /context changed|plan changed/.test(s)
                    ? 'plan_changed'
                    : /failed|interrupted|cancelled/.test(s)
                      ? 'run_failed'
                      : /paused by you/.test(s)
                        ? 'paused_by_user'
                        : /automated checks|coverage/.test(s)
                          ? 'verification_review'
                          : /phase finished/.test(s)
                            ? 'phase_review'
                            : 'unknown';
}
const ids = new Set(['requestId', 'recordId', 'projectId', 'ticketId', 'runId', 'phaseId', 'queueId', 'reviewId']);
const numbers = new Set([
  'statusCode',
  'durationMs',
  'revision',
  'changeVersion',
  'questionCount',
  'answeredCount',
  'eventCount',
  'build',
  'bytes'
]);
const strings = new Set([
  'table',
  'status',
  'provider',
  'type',
  'workspace',
  'action',
  'method',
  'errorCode',
  'outcome',
  'decisionStatus'
]);
const routeWords = new Set(
  'api state build desktop status diagnostics download runs quote cancel artifacts output import queue settings estimate approve resume pause notifications read projects decisions tickets notes questions decision-reviews resolve retry planning review budget connections codex deepseek openrouter anthropic provider-policies backups preview restore export icloud template captures trash models recommendations draft-recommendations'.split(
    ' '
  )
);
export const diagnosticRoute = path =>
  String(path)
    .split('?')[0]
    .split('/')
    .filter(Boolean)
    .map(s => (routeWords.has(s) ? s : ':id'))
    .join('/')
    .slice(0, 200);

// Metadata only: free text, errors, payloads, prompts, filenames and credentials are never serialized.
export function diagnosticFields(input = {}) {
  const result = {};
  for (const [key, value] of Object.entries(input)) {
    if (ids.has(key) && typeof value === 'string' && uuid.test(value)) result[key] = value;
    else if (numbers.has(key) && Number.isFinite(value) && value >= 0) result[key] = Math.min(value, 1e12);
    else if (strings.has(key) && enums.has(value)) result[key] = value;
    else if (key === 'reasonCode' && reasons.has(value)) result[key] = value;
    else if (key === 'allowEdits' && typeof value === 'boolean') result[key] = value;
    else if (key === 'route') result.route = diagnosticRoute(value);
  }
  return result;
}
export function createDiagnostics(dataDir, { maxBytes = 1024 * 1024, fileCount = 5, maxAgeMs = 7 * 86400000 } = {}) {
  const directory = join(dataDir, 'diagnostics'),
    file = i => join(directory, i ? `peyton.${i}.jsonl` : 'peyton.jsonl');
  let chain = Promise.resolve(),
    pending = 0,
    dropped = 0,
    written = 0,
    lastError = '',
    closed = false,
    enabled = true;
  const secureDirectory = async () => {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) throw Object.assign(Error(), { code: 'ELOOP' });
    await chmod(directory, 0o700);
  };
  const handle = async (path, flags) => {
    const fd = await open(path, flags | constants.O_NOFOLLOW, 0o600);
    try {
      const info = await fd.stat();
      if (!info.isFile()) throw Object.assign(Error(), { code: 'EIO' });
      await fd.chmod(0o600);
      return fd;
    } catch (e) {
      await fd.close();
      throw e;
    }
  };
  async function prune() {
    for (let i = 0; i < fileCount; i++)
      try {
        const info = await lstat(file(i));
        if (Date.now() - info.mtimeMs > maxAgeMs) await unlink(file(i));
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
  }
  async function append(line) {
    await secureDirectory();
    await prune();
    let size = 0;
    try {
      const info = await lstat(file(0));
      if (info.isSymbolicLink()) throw Object.assign(Error(), { code: 'ELOOP' });
      size = info.size;
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    if (size + Buffer.byteLength(line) > maxBytes) {
      try {
        await unlink(file(fileCount - 1));
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
      for (let i = fileCount - 2; i >= 0; i--)
        try {
          await rename(file(i), file(i + 1));
        } catch (e) {
          if (e.code !== 'ENOENT') throw e;
        }
    }
    const fd = await handle(file(0), constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT);
    try {
      await fd.writeFile(line);
    } finally {
      await fd.close();
    }
  }
  function log(event, input = {}) {
    if (closed || !enabled || !events.has(event)) return;
    if (pending >= 256) {
      dropped++;
      return;
    }
    const line =
      JSON.stringify({ at: new Date().toISOString(), id: randomUUID(), event, ...diagnosticFields(input) }) + '\n';
    if (Buffer.byteLength(line) > maxBytes) {
      dropped++;
      return;
    }
    pending++;
    chain = chain
      .then(() => append(line))
      .then(
        () => {
          written++;
          lastError = '';
        },
        e => {
          lastError = ['EACCES', 'ENOSPC', 'ELOOP', 'ENOTDIR'].includes(e.code) ? e.code : 'EIO';
          dropped++;
        }
      )
      .finally(() => pending--);
  }
  const status = () => ({
    enabled: !closed && enabled,
    healthy: !lastError,
    lastError,
    pending,
    written,
    dropped,
    maxBytes,
    fileCount,
    retentionDays: Math.round(maxAgeMs / 86400000)
  });
  async function download() {
    await chain;
    await secureDirectory();
    await prune();
    const lines = [];
    for (let i = fileCount - 1; i >= 0; i--)
      try {
        const fd = await handle(file(i), constants.O_RDONLY);
        try {
          if ((await fd.stat()).size <= maxBytes) lines.push(await fd.readFile('utf8'));
        } finally {
          await fd.close();
        }
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
    return Buffer.from(lines.join(''));
  }
  // The owner can turn logging off; existing files still expire on schedule.
  const setEnabled = value => {
    enabled = value === true;
  };
  return {
    log,
    status,
    download,
    setEnabled,
    flush: () => chain,
    close: async () => {
      await chain;
      closed = true;
    }
  };
}
