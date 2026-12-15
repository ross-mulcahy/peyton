import { relative, isAbsolute, resolve } from 'node:path';
import { isSensitivePath } from './sensitive-paths.mjs';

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
  // Deliberately narrow: compound commands, quoted paths and arbitrary scripts remain unclassified.
  let command = String(event.text ?? '');
  const wrapper = /^(?:\S*\/)?(?:ba|z|da)?sh\s+-l?c\s+(['"])([\s\S]*)\1$/.exec(command);
  if (wrapper) command = wrapper[2];
  if (/[;&|<>$`'"\\\n]/.test(command)) return next;
  const words = command.trim().split(/\s+/),
    tool = words.shift()?.split('/').at(-1);
  let kind, files;
  if (tool === 'cat' && words.length && words.every(w => !w.startsWith('-'))) {
    kind = 'whole';
    files = words;
  } else if (tool === 'head' || tool === 'tail') {
    kind = 'excerpt';
    files = words.filter(w => !w.startsWith('-') && !/^\d+$/.test(w));
  } else if (tool === 'sed' && words[0] === '-n' && /^\d+(?:,\d+)?p$/.test(words[1] ?? '')) {
    kind = 'excerpt';
    files = words.slice(2);
  } else return next;
  for (const file of files) {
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
      row.runs++;
      reads.set(key, row);
    }
  }
  return {
    ...summary,
    reads: [...reads.values()].sort((a, b) => b.whole - a.whole || b.runs - a.runs).slice(0, 20),
    limitations:
      'Observed metadata only. Simple cat/head/tail/sed commands are classified; scripts, compound commands and other tools are not. Output bytes are not model tokens. Older runs have no measurements.'
  };
}
