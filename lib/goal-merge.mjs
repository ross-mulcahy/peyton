import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { isSensitivePath } from './sensitive-paths.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const maxInput = 128 * 1024;
const maxOutput = 256 * 1024;
export const hasGoalConflictMarkers = text =>
  text.includes('PEYTON_CONFLICT') || /^(?:<{7}|>{7}|={7}|\|{7})(?:\s|$)/m.test(text);
const eligible = path =>
  !isSensitivePath(path) &&
  path.split('/').every(part => /^[\w-][\w.-]*$/.test(part)) &&
  /\.(?:[cm]?js|jsx|tsx?|py|css|html|txt|md|json)$/i.test(path) &&
  !/(?:^|\/)(?:package(?:-lock)?|credentials|secrets?|tokens?|.*config)\./i.test(path);

// The inventory was verified against its ticket stamp. Reopen just the
// competing versions, checking the same path, mode and bytes before use.
async function textAt(folder, path, meta) {
  const filename = join(folder, path);
  if ((await realpath(filename)) !== filename) return null;
  const file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== meta.size || (stat.mode & 0o7777) !== meta.mode)
      return null;
    const bytes = Buffer.alloc(meta.size + 1);
    let used = 0;
    while (used < bytes.length) {
      const { bytesRead } = await file.read(bytes, used, bytes.length - used, null);
      if (!bytesRead) break;
      used += bytesRead;
    }
    const input = bytes.subarray(0, used);
    if (used !== meta.size || digest(input) !== meta.sha256 || !isUtf8(input)) return null;
    const text = input.toString();
    if (!text.trim() || text.startsWith('\ufeff') || hasGoalConflictMarkers(text) || /\r(?!\n)/.test(text)) return null;
    for (const byte of input) if (byte < 32 && ![9, 10, 13].includes(byte)) return null;
    return text;
  } finally {
    await file.close();
  }
}

export async function resolvedGoalFile(folder, path, meta) {
  if (!meta || meta.size > maxOutput) return false;
  const text = await textAt(folder, path, meta);
  if (!text) return false;
  if (/\.json$/i.test(path)) {
    try {
      parseData(text);
    } catch {
      return false;
    }
  }
  return true;
}

// A longest common subsequence aligns unchanged lines. Count a tie only
// when two different sets of matching indices are possible, not when
// insertion and deletion steps can simply be taken in either order.
function edits(base, variant, budget) {
  const width = variant.length + 1,
    cells = (base.length + 1) * width;
  if (cells > 4000000 || (budget.cells -= cells) < 0) return null;
  const lengths = new Uint16Array(cells),
    ambiguous = new Uint8Array(cells);
  for (let i = base.length - 1; i >= 0; i--)
    for (let j = variant.length - 1; j >= 0; j--) {
      const k = i * width + j,
        down = k + width,
        right = k + 1,
        diag = down + 1;
      const match = base[i] === variant[j];
      const best = match ? 1 + lengths[diag] : Math.max(lengths[down], lengths[right]);
      lengths[k] = best;
      if (!best) continue;
      if (match) ambiguous[k] = Number(ambiguous[diag] || lengths[down] === best || lengths[right] === best);
      else if (lengths[down] === lengths[right])
        ambiguous[k] = Number(ambiguous[down] || ambiguous[right] || lengths[diag] !== best);
      else ambiguous[k] = ambiguous[lengths[down] > lengths[right] ? down : right];
    }
  if (ambiguous[0]) return false;
  const result = [];
  let i = 0,
    j = 0;
  while (i < base.length || j < variant.length) {
    if (base[i] === variant[j]) {
      i++;
      j++;
      continue;
    }
    const start = i,
      first = j;
    while (base[i] !== variant[j]) {
      const k = i * width + j;
      if (j === variant.length || (i < base.length && lengths[k + width] >= lengths[k + 1])) i++;
      else j++;
    }
    result.push({ start, end: i, text: variant.slice(first, j).join('') });
  }
  return result;
}

const lines = text => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
function mergeLines(base, variants, budget) {
  const original = lines(base),
    changes = [];
  for (const text of variants) {
    const patch = edits(original, lines(text), budget);
    if (patch === null) return null;
    if (patch === false) return false;
    changes.push(...patch);
  }
  changes.sort((a, b) => a.start - b.start || a.end - b.end);
  let previous,
    offset = 0;
  const result = [];
  for (const change of changes) {
    const { start, end, text } = change;
    if (previous) {
      if (start === previous.start && end === previous.end && text === previous.text) continue;
      if (start < offset || (start === offset && (previous.start === offset || start === end))) return false;
    }
    result.push(original.slice(offset, start).join(''), text);
    offset = end;
    previous = change;
  }
  return result.join('') + original.slice(offset).join('');
}

// Only ordinary JSON data objects whose tokens survive a lossless parse
// qualify. Reject duplicate keys, unsafe integer conversion and prototype
// keys. Nested values and arrays are atomic, never positionally spliced.
function parseData(text) {
  const data = JSON.parse(text, (key, value) => {
    if (
      ['constructor', 'prototype', '__proto__'].includes(key) ||
      (Number.isInteger(value) && !Number.isSafeInteger(value))
    )
      throw Error('Unsafe JSON data');
    return value;
  });
  const compact = text.replace(/"(?:[^"\\]|\\.)*"|\s+/g, value => (value.startsWith('"') ? value : ''));
  if (!data || typeof data !== 'object' || Array.isArray(data) || JSON.stringify(data) !== compact)
    throw Error('Lossy JSON input');
  return new Map(Object.entries(data));
}

function mergeData(base, variants) {
  try {
    const initial = parseData(base),
      changes = new Map();
    for (const current of variants.map(parseData)) {
      let changed = false;
      for (const key of new Set([...initial.keys(), ...current.keys()])) {
        const value = current.get(key);
        if (JSON.stringify(value) === JSON.stringify(initial.get(key))) continue;
        if (changes.has(key) && JSON.stringify(changes.get(key)) !== JSON.stringify(value)) return false;
        changed = true;
        changes.set(key, value);
      }
      if (!changed) return false;
    }
    for (const key of [...changes.keys()].sort()) {
      if (changes.get(key) === undefined) initial.delete(key);
      else initial.set(key, changes.get(key));
    }
    const indent = base.match(/\n([ \t]+)"/)?.[1] ?? '';
    const result = JSON.stringify(Object.fromEntries(initial), null, indent) + (base.endsWith('\n') ? '\n' : '');
    return base.includes('\r\n') ? result.replaceAll('\n', '\r\n') : result;
  } catch {
    return null;
  }
}

function marked(base, variants) {
  const sections = [['BASE', base], ...variants];
  let result = '';
  for (const [name, text] of sections)
    result +=
      (result ? '=======' : '<<<<<<<') + ' PEYTON_CONFLICT ' + name + '\n' + text + (text.endsWith('\n') ? '' : '\n');
  return result + '>>>>>>> PEYTON_CONFLICT END\n';
}

// Scope all input, memory and diff work to a single graph reconstruction.
// Retry and delivery recompute from verified sources, never from cached disk outputs.
export function goalMerger() {
  const budget = { bytes: 8 * 1024 * 1024, cells: 16000000, files: 128 };
  const cache = new Map();
  return async (path, base, writers, allowRepair) => {
    const mode = base.file?.mode ?? writers[0]?.file?.mode;
    if (!eligible(path) || mode === undefined || mode & 0o113) return null;
    const ordered = writers.toSorted((a, b) => (a.id < b.id ? -1 : 1));
    const key = JSON.stringify([path, base.file, ordered.map(w => [w.id, w.file]), allowRepair]);
    if (cache.has(key)) return cache.get(key);
    if (--budget.files < 0) return null;
    const versions = [];
    for (const source of [base, ...ordered]) {
      const { file } = source;
      if (source === base && !file) {
        versions.push('');
        continue;
      }
      if (!file || file.mode !== mode || file.size > maxInput || (budget.bytes -= file.size) < 0) return null;
      const text = await textAt(source.folder, path, file);
      if (!text) return null;
      versions.push(text);
    }
    const [original, ...variants] = versions;
    if (versions.some(text => text.includes('\r\n') && /(?:^|[^\r])\n/.test(text))) return null;
    const styles = new Set(versions.filter(text => text.includes('\n')).map(text => text.includes('\r\n')));
    if (styles.size > 1) return null;
    // A deliberate revert is still an edit. Do not lose it by treating
    // an exact copy of the ancestor as an unchanged branch.
    /** @type {string|false|null} */
    let result = false;
    if (/\.json$/i.test(path)) {
      if (!base.file) {
        try {
          variants.forEach(parseData);
        } catch {
          return null;
        }
      } else result = mergeData(original, variants);
    } else if (base.file && !variants.includes(original)) result = mergeLines(original, variants, budget);
    if (result === null || (result === false && !allowRepair)) return null;
    const value =
      result === false
        ? marked(
            original,
            ordered.map((w, i) => [w.id, variants[i]])
          )
        : result;
    const bytes = Buffer.from(value);
    if (!bytes.length || bytes.length > maxOutput || (result !== false && hasGoalConflictMarkers(value))) return null;
    const output = {
      file: { size: bytes.length, sha256: digest(bytes), mode },
      bytes,
      marked: result === false
    };
    cache.set(key, output);
    return output;
  };
}
