import { createHash } from 'node:crypto';
import { isSensitivePath } from './sensitive-paths.mjs';
import { capabilities } from './providers.mjs';
import { localWorkerOptions } from './workers.mjs';

const digest = text => createHash('sha256').update(text).digest('hex');
const bytes = value => Buffer.byteLength(JSON.stringify(value));
const unsafe =
  /(?:password|passwd|secret|credential|(?:access|auth|refresh)[_-]?token|api[_-]?key|authorization|bearer|private[_-]?key|\btoken\s*[:=])|-----BEGIN |(?:gh[pousr]_|sk-|AKIA)[A-Za-z0-9_-]{12,}/i;
const excluded = /^(?:\.|node_modules$|build$|dist$|vendor$|credentials?\b|secrets?\b)/i;
export function safeExcerpt(path, text) {
  return (
    typeof path === 'string' &&
    path.length <= 240 &&
    /^[\w./-]+$/.test(path) &&
    !path.startsWith('/') &&
    !isSensitivePath(path, { extra: excluded }) &&
    !unsafe.test(text) &&
    !text.includes('\ufffd') &&
    !text.includes('\0')
  );
}
const declaration =
  /^(?:(?:export|default|public|private|internal|final|async)\s+)*(?:def|function|func|class|struct|enum)\s+([a-zA-Z_]\w*)\b/;
// Ordinary words such as "reply" or "search" are not sufficient evidence.
function identifiers(text) {
  const names = new Set();
  for (const match of text.matchAll(/\b[A-Za-z_]\w{3,79}\b/g)) {
    const name = match[0],
      end = match.index + name.length;
    if (/_|[a-z][A-Z]/.test(name) || text[end] === '(' || (text[match.index - 1] === '`' && text[end] === '`'))
      names.add(name);
  }
  return names;
}

// Only use the pre-edit bytes already captured by Peyton. Never resolve a
// filename from the ticket or treat a reference as permission to open a file.
function excerpts(files, sources, query) {
  if (query.length > 24000) return [];
  const names = identifiers(query);
  const definitions = [];
  const counts = new Map();
  let remaining = 1024 * 1024;
  for (const path of new Set(sources)) {
    if (
      typeof path !== 'string' ||
      path.length > 240 ||
      path.startsWith('/') ||
      !/^[\w./-]+\.(?:py|swift|[cm]?[jt]sx?)$/i.test(path) ||
      isSensitivePath(path, { extra: excluded })
    )
      continue;
    const data = files.get(path);
    if (!data || data.length > 256 * 1024 || data.length > remaining || data.includes(0)) continue;
    remaining -= data.length;
    const lines = data.toString('utf8').split(/\r?\n/);
    const python = /\.py$/i.test(path);
    for (let i = 0; i < lines.length; i++) {
      const symbol = declaration.exec(lines[i])?.[1];
      if (!symbol || symbol.length > 80 || !lines[i].includes(python ? ':' : '{')) continue;
      counts.set(symbol, (counts.get(symbol) ?? 0) + 1);
      let end = i + 1;
      while (end < lines.length && end - i < 56 && /^(?:\s|$)/.test(lines[end])) end++;
      if (end < lines.length && /^\s+\S/.test(lines[end])) continue;
      if (!python && /^};?\s*$/.test(lines[end] ?? '')) end++;
      while (end > i + 1 && !lines[end - 1].trim()) end--;
      const text = lines.slice(i, end).join('\n');
      if (text.length > 2400 || !safeExcerpt(path, text)) continue;
      definitions.push({ path, symbol, start: i + 1, end, text });
      if (definitions.length >= 2000) return [];
    }
  }
  const unique = definitions.filter(d => counts.get(d.symbol) === 1);
  const direct = unique.filter(d => names.has(d.symbol));
  if (!direct.length || direct.length > 5) return [];
  const related = direct.map(d => ({
    path: d.path,
    calls: new Set([...d.text.matchAll(/\b([A-Za-z_]\w{3,79})\s*\(/g)].map(m => m[1]))
  }));
  const selected = [];
  for (const d of [
    ...direct,
    ...unique.filter(d => !names.has(d.symbol) && related.some(s => s.path === d.path && s.calls.has(d.symbol)))
  ]) {
    const item = { kind: 'untrusted_working_copy_excerpt', ...d };
    if (bytes([...selected, item]) <= 4800) selected.push(item);
    if (selected.length === 5) break;
  }
  return selected;
}

// Retrieval is optional. Leave room for all existing history and project
// decisions. Never persist local source in the shared knowledge store.
export function buildSourceContext(run, baseline) {
  const { ticket, project } = run.context;
  if (
    run.type !== 'execute' ||
    !run.allowEdits ||
    !ticket ||
    !baseline ||
    !project ||
    baseline.root !== project.path ||
    !localWorkerOptions(run).length ||
    capabilities(run.provider).billing !== 'subscription' ||
    !capabilities(run.provider).localFiles ||
    project.folderAccess?.mode !== 'read-write' ||
    project.folderAccess.path !== project.path ||
    (project.testProfile.ticketIds?.length && !project.testProfile.ticketIds.includes(ticket.id)) ||
    run.context.peytonChecks ||
    run.retryOf ||
    run.context.ticketScreenshots?.length ||
    run.benchmarkTextOnly
  )
    return [];
  return excerpts(
    baseline.files,
    project.testProfile.sources ?? [],
    [ticket.title, ticket.requirements, ticket.acceptance].join('\n')
  );
}

export function sourceReceipt(items) {
  return items.map(({ text, path, start, end, symbol }) => ({
    path,
    start,
    end,
    symbol,
    bytes: Buffer.byteLength(text),
    sha256: digest(text)
  }));
}
