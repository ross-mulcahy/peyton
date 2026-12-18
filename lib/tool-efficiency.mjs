import { relative, isAbsolute, resolve } from 'node:path';
import { isSensitivePath } from './sensitive-paths.mjs';

// Parse literal reads only. Never invoke a shell or open a worker-supplied path.
function literalReads(text) {
  const wrapper = /^(?:\S*\/)?(?:ba|z|da)?sh\s+-l?c\s+(['"])([\s\S]*)\1$/.exec(text);
  const command = wrapper ? wrapper[2] : text;
  if (/[\n\r`$<>\\]/.test(command)) return [];
  const reads = [];
  for (const part of command.split(/\s+&&\s+/).slice(0, 32)) {
    const words = part.trim().match(/'[^']*'|"[^"]*"|[^\s'"]+/g);
    if (!words || words.join(' ') !== part.trim().replace(/\s+/g, ' ')) continue;
    const [tool, ...args] = words.map(word => word.replace(/^(['"])(.*)\1$/, '$2'));
    const name = tool.split('/').at(-1);
    let kind = 'excerpt',
      ranges = [];
    if (name === 'sed' && args[0] === '-n' && /^(?:\d{1,7}(?:,\d{1,7})?p;?){1,32}$/.test(args[1])) {
      ranges = args[1]
        .split(';')
        .filter(Boolean)
        .map(s => {
          const [start, end = start] = s.slice(0, -1).split(',').map(Number);
          return [start, end];
        });
      if (ranges.some(([a, b]) => !a || a > b)) continue;
      args.splice(0, 2);
    } else if (name === 'head' || name === 'tail') {
      let count = 10;
      if (args[0] === '-n' && /^\d{1,7}$/.test(args[1])) count = Number(args.splice(0, 2)[1]);
      else if (/^-\d{1,7}$/.test(args[0])) count = -Number(args.shift());
      if (name === 'head' && count) ranges = [[1, count]];
    } else if (name === 'cat') kind = 'whole';
    else continue;
    if (args[0] === '--') args.shift();
    if (!args.length || args.some(path => !path || path.startsWith('-') || !/^[-\w./ ]{1,240}$/.test(path))) continue;
    for (const file of args) reads.push({ file, kind, ranges });
  }
  return reads;
}

// Inclusive intervals keep even very large requests bounded. Count each
// repeated line once per repeated request, including requests inside a call.
function mergeRange(read, start, end) {
  let a = start,
    b = end,
    repeated = 0;
  const kept = [];
  for (const [lo, hi] of read.ranges ?? []) {
    if (hi < a - 1 || lo > b + 1) kept.push([lo, hi]);
    else {
      repeated += Math.max(0, Math.min(end, hi) - Math.max(start, lo) + 1);
      a = Math.min(a, lo);
      b = Math.max(b, hi);
    }
  }
  if (kept.length >= 64) return false;
  read.ranges = [...kept, [a, b]].sort((x, y) => x[0] - y[0]);
  read.requested = (read.requested ?? 0) + end - start + 1;
  read.overlap = (read.overlap ?? 0) + (read.whole ? end - start + 1 : repeated);
  return true;
}

// Metadata only: no tool output bodies, file contents or paths outside this project's folder.
export function recordToolEfficiency(state, event, root) {
  if (!['command_execution', 'mcp_tool_call', 'web_search'].includes(event.type) || event.status !== 'completed')
    return state;
  const next = state ?? {
    completed: 0,
    outputBytes: 0,
    measuredOutputs: 0,
    largeOutputs: 0,
    reads: [],
    seen: [],
    truncated: false
  };
  if (!event.itemId || next.seen.includes(event.itemId)) return next;
  if (next.seen.length >= 1000) {
    next.truncated = true;
    return next;
  }
  next.seen.push(event.itemId);
  next.completed++;
  if (Number.isSafeInteger(event.outputBytes) && event.outputBytes >= 0) {
    next.measuredOutputs++;
    next.outputBytes += event.outputBytes;
    if (event.outputBytes > 32000) next.largeOutputs++;
  }
  if (event.type !== 'command_execution' || !root) return next;
  if (event.exitCode != null && event.exitCode !== 0) return next;
  for (const { file, kind, ranges } of literalReads(String(event.text ?? '').slice(0, 10000))) {
    const path = relative(root, resolve(root, file));
    if (!path || path.startsWith('..') || isAbsolute(path) || isSensitivePath(path)) continue;
    let read = next.reads.find(r => r.path === path);
    if (!read) {
      if (next.reads.length >= 100) {
        next.truncated = true;
        continue;
      }
      read = { path, whole: 0, excerpt: 0 };
      next.reads.push(read);
    }
    read[kind]++;
    for (const [start, end] of ranges) if (!mergeRange(read, start, end)) next.truncated = true;
  }
  return next;
}

export function toolEfficiencyReport(runs) {
  const reads = new Map();
  const summary = { runs: 0, completed: 0, outputBytes: 0, measuredOutputs: 0, largeOutputs: 0, truncatedRuns: 0 };
  for (const run of runs) {
    const value = run.toolEfficiency;
    if (!value) continue;
    summary.runs++;
    summary.truncatedRuns += value.truncated ? 1 : 0;
    for (const key of ['completed', 'outputBytes', 'measuredOutputs', 'largeOutputs']) summary[key] += value[key];
    for (const read of value.reads) {
      const key = JSON.stringify([run.projectId, read.path]);
      const row = reads.get(key) ?? { projectId: run.projectId, path: read.path, whole: 0, excerpt: 0, runs: 0 };
      row.whole += read.whole;
      row.excerpt += read.excerpt;
      row.requested = (row.requested ?? 0) + (read.requested ?? 0);
      row.overlap = (row.overlap ?? 0) + (read.overlap ?? 0);
      row.runs++;
      reads.set(key, row);
    }
  }
  return {
    ...summary,
    reads: [...reads.values()].sort((a, b) => b.whole - a.whole || b.runs - a.runs).slice(0, 20),
    limitations:
      'Observed metadata only. Line overlap counts literal sed and head ranges within a run. Scripts and indirect reads can be missed. Output bytes are not model tokens. Older runs have no measurements.'
  };
}
