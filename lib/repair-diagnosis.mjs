import { createHash } from 'node:crypto';
import { safeExcerpt } from './build-source.mjs';
import { editable, priorReads } from './repair-focus.mjs';
import { isTestFile } from './test-integrity.mjs';
import { runTokens, workerAllowance } from './mission-budget.mjs';

export const strategy = 'verification-diagnosis-v1';
export const testInput = path =>
  isTestFile(path) || /(?:^|\/)(?:test[_-][^/]+|[^/]+(?:Tests?|Spec|_tests?))\.[^.]+$/.test(path);

// Count distinct, successful read commands. A single compound command can
// mention a region several times. No shell text is persisted or executed here.
export function exploration(events, paths) {
  const seen = new Map(),
    commands = new Map(),
    ids = new Set();
  let reads = 0,
    repeated = 0;
  for (const event of events.slice(-200)) {
    if (event.type === 'file_change' && ['completed', 'succeeded'].includes(event.status)) {
      seen.clear();
      commands.clear();
      reads = 0;
      repeated = 0;
      continue;
    }
    if (event.type !== 'command_execution' || event.status !== 'completed' || event.exitCode !== 0) continue;
    if (event.itemId && ids.has(event.itemId)) continue;
    if (event.itemId) ids.add(event.itemId);
    const text = String(event.text).slice(0, 10000);
    if (!/(?:^|[\s;"'])(?:sed|head|tail|cat|grep|rg)\s/.test(text)) continue;
    const key = createHash('sha256').update(text).digest('hex');
    let overlap = 0;
    for (const [path, ranges] of priorReads([event])) {
      if (!paths.includes(path)) continue;
      const lines = seen.get(path) ?? new Set();
      const current = new Set();
      for (const { start, end } of ranges) for (let n = start; n <= end; n++) current.add(n);
      for (const n of current)
        if (lines.has(n)) overlap++;
        else lines.add(n);
      seen.set(path, lines);
    }
    if (commands.has(key) || overlap >= 12) repeated++;
    commands.set(key, true);
    reads++;
  }
  return { reads, repeated, loop: reads >= 3 && repeated >= 2 };
}

// Locations are hints. Re-read only screened Git inputs and send no historical
// text to the worker. Source and verifier digests bind this report to one copy.
export function diagnose(snapshot, paths, boundary, events) {
  const history = exploration(events, paths);
  const locations = [],
    observations = [];
  const add = (path, line, kind) => {
    if (locations.length < 96) locations.push({ file: path, line, kind });
  };
  let remaining = 4 * 1024 * 1024;
  for (const path of new Set(paths)) {
    const blob = snapshot.files.get(path);
    if (!blob || !editable(path) || !safeExcerpt(path, '') || blob.bytes.length > remaining || blob.bytes.includes(0))
      continue;
    remaining -= blob.bytes.length;
    const source = blob.bytes.toString('utf8');
    if (!/connector/i.test(source)) continue;
    const lines = source.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].slice(0, 1000);
      if (locations.length >= 96) break;
      if (!safeExcerpt(path, line)) continue;
      if (/connector (?:saves|rejects)|smoke\w*connector\s*\(/i.test(line)) add(path, i + 1, 'fixture');
      else if (/(?:class|struct|func|function|def|fn)\s+\w*connector|--peyton-connector/i.test(line))
        add(path, i + 1, 'entry');
      else if (/accountBinding|--scoped-testing|peyton-app-check-v1|\.root\b|\b(?:execute|readRequests)\(/.test(line))
        add(path, i + 1, 'protocol');
      if (/connector.*\.start\(/i.test(line)) {
        const offset = lines.slice(i + 1, i + 25).findIndex(s => /account\w*\.load\(|reconnect\(/i.test(s));
        if (offset >= 0) {
          observations.push({ path, launch: i + 1, nearbyAccountRead: i + 2 + offset });
          add(path, i + 2 + offset, 'account');
        }
      }
    }
  }
  return {
    strategy,
    source: snapshot.hash,
    key: boundary.key,
    missing: boundary.missing,
    hostChecksPassed: boundary.host,
    positiveFixture: boundary.fixture,
    history,
    locations,
    observations: observations.slice(0, 10)
  };
}

// Failed-check responses already have an implementation. Prefer the actual
// failure site, fixture I/O and the host protocol over a second investigation.
// Prefer the actual throw site and the code constructing its inputs.
// Scan only eligible source. Exception strings are data, never regexes.
function targetedLocations(snapshot, paths, failure) {
  const suffix = failure.exception?.split('.').slice(-2).join('.');
  const pathDependent = failure.comparison?.outputSensitive;
  if (!suffix && !pathDependent) return [];
  let remaining = 4 * 1024 * 1024;
  const hits = [];
  for (const file of paths) {
    const blob = snapshot.files.get(file);
    if (!blob || !editable(file) || !safeExcerpt(file, '') || blob.bytes.length > remaining || blob.bytes.includes(0))
      continue;
    remaining -= blob.bytes.length;
    const lines = blob.bytes.toString('utf8').split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].slice(0, 1000);
      if (!safeExcerpt(file, line)) continue;
      const thrown = suffix && line.includes(suffix) && /\b(?:throw|raise|reject|return)\b/.test(line);
      const physical =
        pathDependent &&
        /\b(?:realpath|canonicalize|resolvingSymlinksInPath|standardizedFileURL|toRealPath|EvalSymlinks)\b/.test(line);
      if (thrown || physical) hits.push({ file, line: i + 1, kind: thrown ? 'exception' : 'path' });
      if (hits.length > 10) return [];
    }
  }
  return hits.sort(
    (a, b) => Number(testInput(b.file)) - Number(testInput(a.file)) || a.file.localeCompare(b.file) || a.line - b.line
  );
}
export function checkLocations(snapshot, paths, failure) {
  const targets = targetedLocations(snapshot, paths, failure);
  if (targets.length) return targets;
  const locations = [];
  let remaining = 4 * 1024 * 1024;
  for (const file of paths) {
    const blob = snapshot.files.get(file);
    if (!blob || !editable(file) || !safeExcerpt(file, '') || blob.bytes.length > remaining) continue;
    remaining -= blob.bytes.length;
    const targets = new Set(
      failure.locations.filter(v => v.startsWith(file.split('/').at(-1) + ':')).map(v => Number(v.split(':').at(-1)))
    );
    const lines = blob.bytes.toString('utf8').split('\n');
    if (failure.cause === 'compiler error') {
      // Include matching declarations even when the previous definition
      // is outside the excerpt around the diagnostic.
      const symbol = line =>
        line?.slice(0, 1000).match(/\b(?:let|var|const|func|function|class|struct|def)\s+([A-Za-z_]\w*)\b/)?.[1];
      const names = new Set([...targets].map(n => symbol(lines[n - 1])).filter(Boolean));
      for (let i = 0; i < lines.length; i++) if (names.has(symbol(lines[i]))) targets.add(i + 1);
    }
    for (let i = 0; i < lines.length && locations.length < 48; i++) {
      const line = lines[i].slice(0, 1000);
      if (
        targets.has(i + 1) ||
        (failure.cause !== 'compiler error' &&
          (/PEYTON_TEST_ROOT|PEYTON_CONNECTOR_FIXTURES|report\.json|--scoped-testing|[.]scoped .*accountBinding|connectorCompatibility/.test(
            line
          ) ||
            (testInput(file) &&
              (/temporaryDirectory|mkdtemp|PEYTON_TEST_OUTPUT_DIR/.test(line) ||
                failure.tests.some(name => line.includes(name))))))
      )
        locations.push({ file, line: i + 1, kind: 'check' });
    }
  }
  return locations;
}

// During a redirect use contiguous windows around protocol and fixture
// locations so an implementation does not have to reconstruct split functions.
export function implementationContext(snapshot, diagnosis, focus) {
  const compact = diagnosis.locations.some(a => a.kind === 'exception' || a.kind === 'path');
  const excerpts = [];
  for (const path of new Set(diagnosis.locations.map(a => a.file))) {
    const lines = snapshot.files.get(path).bytes.toString('utf8').split('\n');
    const windows = [];
    for (const loc of diagnosis.locations.filter(a => a.file === path)) {
      const start = Math.max(1, loc.line - (compact ? 12 : 7)),
        end = Math.min(lines.length, loc.line + (compact ? 9 : loc.kind === 'account' ? 42 : 26));
      const last = windows.at(-1);
      if (last && start <= last.end + 12) last.end = Math.max(last.end, end);
      else windows.push({ start, end });
    }
    for (const { start, end } of windows) {
      let at = start;
      for (let i = start; i <= end + 1; i++) {
        if (i <= end && safeExcerpt(path, lines[i - 1])) continue;
        if (i > at) {
          const source = lines.slice(at - 1, i - 1).join('\n');
          const priorReads = Math.max(
            0,
            ...focus.excerpts.filter(a => a.path === path && a.start < i && a.end >= at).map(a => a.priorReads ?? 0)
          );
          const item = { kind: 'untrusted_working_copy_excerpt', path, start: at, end: i - 1, priorReads, source };
          if (
            safeExcerpt(path, source) &&
            Buffer.byteLength(JSON.stringify([...excerpts, item])) <= (compact ? 8400 : 32000)
          )
            excerpts.push(item);
        }
        at = i + 1;
      }
    }
  }
  if (!excerpts.length) return focus;
  if (compact)
    return {
      diagnosis,
      excerpts,
      index: [],
      failedCheck: focus.failedCheck,
      checkpoint: focus.checkpoint,
      previousCorrection: focus.previousCorrection,
      focused: true
    };
  return {
    ...focus,
    excerpts,
    index: focus.index.filter(a => !excerpts.some(b => a.path === b.path && a.start <= b.end && a.end >= b.start))
  };
}

// The clean-diff reviewer has no tools. Prefer its own measured cost with
// headroom. Unknown review costs keep a conservative reserve.
export function repairBudget(state, runs, ticketId, stage) {
  const available = workerAllowance(state, runs, ticketId);
  if (!available || available < 96000) return null;
  const sample = runs
    .filter(
      r =>
        r.type === 'review' &&
        r.projectId === state.projectId &&
        r.ticketId === ticketId &&
        r.status === 'succeeded' &&
        r.benchmarkTextOnly &&
        runTokens(r) > 0
    )
    .slice(-3);
  const forecast = sample.length ? Math.ceil(Math.max(...sample.map(runTokens)) * 1.3) : 100000;
  const reserve = Math.max(48000, Math.min(200000, forecast, available - 48000));
  const room = available - reserve;
  const ratio = stage === 'explore' ? 0.55 : stage === 'tests' ? 0.8 : 1;
  return { stage, available, reserve, allowance: Math.min(room, Math.max(48000, Math.floor(room * ratio))) };
}
