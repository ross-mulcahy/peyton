import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { safeExcerpt, sourceReceipt } from './build-source.mjs';
import { priorReads, stepCriteria } from './build-steps.mjs';
import { editable } from './repair-focus.mjs';
import { isTestFile } from './test-integrity.mjs';
import { sourceFile } from './source-repository.mjs';

const size = value => Buffer.byteLength(JSON.stringify(value));
const words = text =>
  new Set(
    text
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .toLowerCase()
      .match(/[a-z]{4,}/g) ?? []
  );
const declaration =
  /^\s*(?:(?:private|public|final|export|async|static)\s+)*(?:def|function|func|class|struct|interface|fn|enum)\s+([A-Za-z_]\w{1,79})\b/;
const overlap = (read, start, end) => read?.whole || read?.ranges?.some(([lo, hi]) => lo <= end && hi >= start);

// Reconstruct the handoff from the same screened source snapshot used for
// checkpoint identity. Neither a tool result nor a failure can add a path.
export function implementationFocus(run, plan, snapshot, history, currentReads = []) {
  const { ticket, project } = run.context;
  const { unit } = run,
    profile = project.testProfile;
  const previous = history.find(r => r.id === plan.from && r.sourceCheckpoint?.sha === plan.sha);
  const proof =
    unit.parentId &&
    unit.sha === plan.sha &&
    history.findLast(
      r =>
        r.type === 'verification' &&
        r.ticketId === ticket.id &&
        r.projectId === project.id &&
        r.revision === ticket.revision &&
        r.phaseId === run.phaseId &&
        r.postBuild?.buildRunId === unit.parentId &&
        r.postBuild.checkpoint?.sha === plan.sha
    );
  const failures = (proof?.report?.checks ?? []).filter(c => !c.passed && c.failure).map(c => c.failure);
  const identifiers = key =>
    failures
      .flatMap(f => f[key] ?? [])
      .filter(s => typeof s === 'string' && /^[\w.:-]{1,120}$/.test(s) && safeExcerpt('id', s))
      .slice(0, 12);
  const tests = identifiers('tests'),
    locations = identifiers('locations');
  const files = new Map();
  let room = 2 * 1024 * 1024;
  for (const path of new Set([...unit.files, ...(profile.sources ?? [])])) {
    if (!editable(path) || !safeExcerpt(path, path) || !sourceFile(path)) continue;
    const bytes = snapshot.files.get(path)?.bytes;
    if (!bytes || bytes.length > Math.min(room, 256 * 1024) || bytes.includes(0)) continue;
    room -= bytes.length;
    files.set(path, bytes.toString('utf8').split(/\r?\n/));
  }
  const reads = [...currentReads, ...priorReads(previous, project.path)]
    .filter(r => files.has(r.path))
    .slice(0, 12)
    .map(r => ({ path: r.path, whole: Boolean(r.whole), ranges: (r.ranges ?? []).slice(0, 8) }));
  const terms = words(unit.repair ? (ticket.requirements ?? '') : (stepCriteria(ticket, profile)[unit.index] ?? ''));
  const refs = new Set();
  for (const [path, lines] of files)
    if (unit.files.includes(path) && isTestFile(path))
      for (const line of lines.slice(0, 150))
        if (safeExcerpt(path, line)) for (const m of line.matchAll(/\b([A-Za-z_]\w{3,64})\s*\(/g)) refs.add(m[1]);
  const candidates = [];
  for (const [path, lines] of files) {
    const test = isTestFile(path),
      draft = unit.files.includes(path);
    let symbol = '',
      start = 0,
      anchor = 0;
    for (let i = 0; i <= lines.length; i++) {
      const line = lines[i] ?? '',
        name = line.match(declaration)?.[1];
      const omit = line.length > 600 || !safeExcerpt(path, line);
      if (i === lines.length || name || omit || i - start >= 36) {
        if (candidates.length >= 4000) break;
        if (i > start) {
          const text = lines.slice(start, i).join('\n');
          const match =
            tests.some(id => text.includes(id.split('.').at(-1))) ||
            locations.some(loc => {
              const [file, n] = loc.split(':');
              return path.split('/').at(-1) === file && Number(n) > start && Number(n) <= i;
            });
          const hits = set => [...set].filter(w => terms.has(w)).length;
          const traced =
            run.diagnosis?.strategy === 'production' &&
            run.diagnosis.locations.some(([file, n]) => file === path && n > start && n <= i);
          const producer =
            run.diagnosis?.strategy === 'production' &&
            !test &&
            run.diagnosis.locations.some(([file]) => file === path) &&
            (/return\s*\{|\[.*?\]\s*=|\b(?:dict|json\.dumps)\(/.test(text) ||
              /^(fetch|list|load|read|store|save|snapshot)/i.test(symbol));
          const adjacent =
            producer && run.diagnosis.locations.some(([file, n]) => file === path && Math.abs(n - i) <= 105);
          const cited = unit.reviewTargets?.locations?.some(([file, n]) => file === path && n > start && n <= i);
          const score =
            (cited ? 700 : 0) +
            (traced
              ? 600
              : adjacent && /return\s*\{|\[.*?\]\s*=/.test(text)
                ? 470
                : adjacent
                  ? 280
                  : producer
                    ? 110
                    : 0) +
            (unit.repair && !test && /^(?:start|restore|reconnect|launch|load|open)/i.test(symbol) ? 110 : 0) +
            (run.diagnosis?.experiment === 'match-write-key' &&
            !test &&
            /^(?:store|save|put|write|load|snapshot|read|get|connect|fetch|lookup)/i.test(symbol)
              ? 90
              : 0) +
            (i <= anchor && !test ? 36 : 0) +
            (match ? 200 : 0) +
            (draft && test ? 90 : 0) +
            (refs.has(symbol) && !test ? 70 : 0) +
            (reads.some(r => r.path === path && overlap(r, start + 1, i)) ? 30 : 0) +
            hits(words(symbol)) * 12 +
            Math.min(10, hits(words(text))) +
            (draft ? 4 : 0);
          if (score && text.trim() && safeExcerpt(path, text + ' ' + symbol))
            candidates.push({ score, test, item: { path, start: start + 1, end: i, symbol, text } });
        }
        start = omit ? i + 1 : i;
        if (name) {
          symbol = omit ? '' : name;
          if (refs.has(symbol)) anchor = i + 42;
        }
      }
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  const excerpts = [];
  for (const test of [true, false]) {
    let left = test ? 5500 : 13500;
    for (const c of candidates)
      if (c.test === test && size(c.item) < left && excerpts.length < (test ? 16 : 40)) {
        excerpts.push(c.item);
        left -= size(c.item) + 1;
      }
  }
  excerpts.sort((a, b) => a.path.localeCompare(b.path) || a.start - b.start);
  const evidence = { tests, locations, reads, excerpts };
  return { evidence, receipt: { ...evidence, excerpts: sourceReceipt(excerpts) } };
}

// Detect broad discovery at the next provider usage boundary. A worker
// may check one missing fact before editing. A redirect gets no shell.
export function beforeEditLimit(measured, redirect = false) {
  if (!measured) return;
  if (redirect && measured.completed) return 'Read attempted during patch-only recovery';
  if (
    measured.completed > 1 ||
    measured.outputBytes > 6000 ||
    measured.reads.some(r => r.whole || (r.requested ?? 0) > 80)
  )
    return 'Edit required before further exploration';
}

// Provider events are hints. Only an actual local source change can release
// the pre-edit read limit. Final verification still requires changed Git bytes.
export function observedEdit(snapshot, root, changes) {
  for (const { path } of changes.slice(0, 32)) {
    if (typeof path !== 'string') continue;
    const full = resolve(root, path),
      file = relative(root, full);
    if (file.startsWith('..') || isAbsolute(file) || !editable(file) || !sourceFile(file)) continue;
    let fd;
    try {
      if (realpathSync(full) !== full) continue;
      fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 512 * 1024 || stat.size === 0) continue;
      const bytes = readFileSync(fd);
      if (!bytes.includes(0) && bytes.toString('utf8').trim() && !snapshot.files.get(file)?.bytes.equals(bytes))
        return true;
    } catch {
      // Deleted, redirected or unreadable files cannot release the gate.
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
  return false;
}
