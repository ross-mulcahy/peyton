// The CLI sends total usage on exit. During a local subscription turn,
// read only the current thread's incremental counters. Never forward a
// transcript, prompt, tool result or an unrecognized event to the host.
import { constants } from 'node:fs';
import { open, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { normalizedUsage } from './ai-usage.mjs';

export function tokenCounter(line) {
  if (!line.includes('"type":"token_count"')) return;
  try {
    const { type, payload } = JSON.parse(line);
    if (type !== 'event_msg' || payload?.type !== 'token_count') return;
    const usage = normalizedUsage(payload.info?.total_token_usage);
    if (!usage) return;
    return {
      input_tokens: usage.inputTokens,
      output_tokens: usage.outputTokens,
      ...(usage.cachedInputTokens != null ? { cached_input_tokens: usage.cachedInputTokens } : {})
    };
  } catch {
    return;
  }
}

// The CLI can already be submitting the next context by the time a
// counter is flushed. Stop with room for a growing context and its reply.
export function shouldYield(total, previous, limit) {
  const next = Math.max(24000, Math.ceil((total - previous) * 1.5) + 8192);
  return total >= limit || (total > 0 && total + next >= limit);
}

export function monitorSession(
  session,
  limit,
  notify,
  root = join(homedir(), '.codex', 'sessions'),
  currentLimit = () => limit
) {
  if (
    !Number.isSafeInteger(limit) ||
    limit <= 0 ||
    typeof session !== 'string' ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(session)
  )
    return;
  const start = Date.now();
  let file,
    previous = 0,
    offset = 0,
    tail = '',
    closed = false,
    busy = false;
  const close = () => {
    closed = true;
    clearInterval(timer);
  };
  const poll = async () => {
    if (closed || busy) return;
    busy = true;
    try {
      if (!file) {
        const date = new Date(start);
        const dir = join(
          root,
          String(date.getFullYear()),
          String(date.getMonth() + 1).padStart(2, '0'),
          String(date.getDate()).padStart(2, '0')
        );
        const names = (await readdir(dir)).filter(
          n => n.startsWith('rollout-') && n.endsWith('-' + session + '.jsonl')
        );
        if (names.length !== 1) return;
        const path = join(dir, names[0]);
        if ((await realpath(path)) !== path) return;
        file = path;
      }
      const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 || stat.birthtimeMs < start - 60000)
          return close();
        if (stat.size <= offset) return;
        const buffer = Buffer.alloc(Math.min(stat.size - offset, 512 * 1024));
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
        offset += bytesRead;
        const lines = (tail + buffer.toString('utf8', 0, bytesRead)).split('\n');
        tail = lines.pop().slice(-32768);
        let newest = 0,
          prior = previous,
          latest;
        for (const line of lines) {
          const usage = tokenCounter(line);
          if (!usage) continue;
          const total = usage.input_tokens + usage.output_tokens;
          if (total <= previous) continue;
          prior = previous;
          previous = newest = total;
          latest = usage;
        }
        const active = currentLimit();
        if (
          !closed &&
          latest &&
          shouldYield(newest, prior, Number.isSafeInteger(active) && active > 0 ? Math.min(active, limit) : limit)
        ) {
          close();
          notify(latest);
        }
      } finally {
        await handle.close();
      }
    } catch {
      /* No local counter. Dispatch still checks final usage. */
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(poll, 150);
  timer.unref();
  return close;
}
