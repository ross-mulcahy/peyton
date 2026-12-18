// Only use screened blobs from the checkout. Commands are never replayed, and
// their output, narrative and arbitrary paths never enter the next context.
import { safeExcerpt } from './build-source.mjs';

export const editable = path => /\.(?:swift|py|[cm]?[jt]sx?|go|rs|m|mm|cpp|h|kt|java)$/.test(path);
const limit = 12000;
const tokens = s =>
  new Set(
    s
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .toLowerCase()
      .match(/[a-z]{4,}/g) ?? []
  );
const declaration =
  /\b(?:func|function|def|fn|class|struct|enum|interface|fun|impl)\s+([\w$]+)|^\s*(?:export\s+)?(?:const|let|var)\s+([\w$]+)\s*=.*=>/;

export function priorReads(events) {
  const reads = new Map();
  for (const e of events.slice(-200)) {
    if (e.type !== 'command_execution' || e.status !== 'completed' || e.exitCode !== 0) continue;
    const cmd = String(e.text)
      .slice(0, 10000)
      .replace(/^\S*sh -l?c (['"])(.*)\1$/, '$2');
    // Recognize a small subset of literal, relative read ranges as location hints only.
    for (const m of cmd.matchAll(/(?:^|;\s*)sed -n ['"]?([\d,p;]{2,100})['"]? (?:\.\/)?([\w./-]+)(?=;|$)/g)) {
      const ranges = reads.get(m[2]) ?? [];
      for (const range of m[1].split(';')) {
        const pair = /^(\d+)(?:,(\d+))?p$/.exec(range);
        if (!pair || ranges.length >= 64) continue;
        const start = Number(pair[1]),
          end = Number(pair[2] ?? pair[1]);
        if (start > 0 && start <= end && end - start <= 300) ranges.push({ start, end });
      }
      reads.set(m[2], ranges);
    }
  }
  return reads;
}

// Rank declaration-sized windows by the failing checks, exact locations,
// changes and earlier reads. Split long bodies and never repeat a line.
export function repairFocus(
  snapshot,
  paths,
  criteria,
  { events = [], changed = [], locations = [], previousLocations = [] } = {}
) {
  const reads = priorReads(events),
    terms = tokens(criteria),
    candidates = [];
  let remaining = 4 * 1024 * 1024;
  for (const path of new Set(paths)) {
    if (candidates.length >= 8000) break;
    const blob = snapshot.files.get(path);
    const bytes = blob?.bytes ?? blob;
    if (
      !Buffer.isBuffer(bytes) ||
      !editable(path) ||
      !safeExcerpt(path, '') ||
      bytes.length > remaining ||
      bytes.includes(0)
    )
      continue;
    remaining -= bytes.length;
    const lines = bytes.toString('utf8').split('\n');
    const hints = reads.get(path) ?? [],
      anchors = locations.filter(l => l.file === path),
      earlier = previousLocations.filter(l => l.path === path);
    let symbol = '',
      start = 0,
      score = 0,
      hits = 0;
    for (let i = 0; i <= lines.length; i++) {
      const line = lines[i]?.slice(0, 1000),
        match = line?.match(declaration);
      if (i === lines.length || match || i - start >= 36) {
        if (i > start) {
          const seen = hints.filter(h => h.start <= i && h.end > start).length;
          const targeted = anchors.some(a => a.line > start && a.line <= i);
          const priority =
            (targeted ? 100 : 0) +
            (earlier.some(l => l.start <= i && l.end > start) ? 3 : 0) +
            Math.min(seen, 4) * 6 +
            score +
            Math.min(hits, 10) +
            (changed.includes(path) ? 3 : 0) +
            (/^(?:start|decode|handle|perform|validate|verify|check)/i.test(symbol) && (hits || seen) ? 14 : 0) -
            (/^(?:smoke|test)/i.test(symbol) ? 8 : 0);
          if (priority > 0) candidates.push({ path, symbol, start: start + 1, end: i, priority, seen, lines });
        }
        if (candidates.length >= 8000) break;
        if (match) symbol = match[1] ?? match[2];
        start = i;
        score = 0;
        hits = 0;
      }
      if (!line) continue;
      for (const term of tokens(line))
        if (terms.has(term)) {
          if (match) score += term.length >= 8 ? 14 : 4;
          hits++;
        }
    }
  }
  candidates.sort((a, b) => b.priority - a.priority || a.path.localeCompare(b.path) || a.start - b.start);
  const excerpts = [],
    index = [];
  for (const { path, symbol, start, end, seen, lines } of candidates.slice(0, 40)) {
    const item = { path, symbol: symbol.slice(0, 96), start, end, priorReads: seen };
    const source = lines.slice(start - 1, end).join('\n');
    if (!source.trim() || !safeExcerpt(path, source + ' ' + symbol)) continue;
    const entry = { kind: 'untrusted_working_copy_excerpt', ...item, source };
    if (excerpts.length < 10 && Buffer.byteLength(JSON.stringify([...excerpts, entry])) <= limit - 1600) {
      excerpts.push(entry);
    } else if (index.length < 10 && Buffer.byteLength(JSON.stringify([...index, item])) < 1450) index.push(item);
  }
  return { excerpts, index };
}
