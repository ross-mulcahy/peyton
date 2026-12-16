import { createHash } from 'node:crypto';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isTestFile } from './test-integrity.mjs';
import { isSensitivePath } from './sensitive-paths.mjs';
import { confined } from './verification.mjs';
import { fail } from './store.mjs';

export const digest = value => createHash('sha256').update(value).digest('hex');
const binding = ({ path, inputs }) => digest(JSON.stringify([path, ...inputs.map(digest)]));
const unsafe = value =>
  /\0|^(?:<{7}|>{7}|={7}|\|{7})|-----BEGIN .*PRIVATE KEY-----|\b(?:ghp_|github_pat_|sk-)[\w-]{18,}|\b(?:password|access_token|api_key)\s*[:=]\s*['"][^'"]{8}/im.test(
    value
  );

// Capture just the unresolved regions of the first contested pair per file.
// Context is never writable. Each slot is bound to the exact three inputs.
export function collectRegions() {
  const files = new Map();
  const parts = new Map();
  function capture(part) {
    const { path, regions, pieces, changes, inputs } = part;
    if (
      files.has(path) ||
      isSensitivePath(path) ||
      isTestFile(path) ||
      /(?:^|\/)(?:tests?|specs?|fixtures?|scripts?|migrations?|vendor|build)(?:\/|\.|$)|(?:test|spec)s?\.(swift|py)$/i.test(
        path
      ) ||
      !/\.(py|swift)$/.test(path)
    )
      return;
    parts.set(path, part);
    const key = binding(part);
    const slots = [];
    for (const [index, [base, left, right]] of regions.entries()) {
      if (changes[index].code !== undefined) continue;
      slots.push({
        id: 'file' + (files.size + 1) + '-section' + (index + 1),
        index,
        base,
        left,
        right,
        before: pieces[index].slice(-800),
        after: pieces[index + 1].slice(0, 800)
      });
    }
    files.set(path, { key, path, left: digest(inputs[1]), right: digest(inputs[2]), slots });
  }
  function plan(report, entries, dependencies = undefined) {
    const blocked = report.files.filter(f => f.outcome === 'conflict');
    if (!blocked.length || blocked.length > 4 || blocked.length !== report.blocked) return null;
    const requests = [];
    for (const f of blocked) {
      const file = files.get(f.path);
      if (
        !file ||
        !file.slots.length ||
        file.slots.length !== f.conflicts ||
        f.drift ||
        f.againstProject ||
        f.competing?.length !== 2
      )
        return null;
      const owner = sha =>
        dependencies?.files.some(d => d.path === file.path && d.after === sha)
          ? dependencies.ticketId
          : entries.find(i => i.changes.some(c => c.path === file.path && c.after === sha))?.ticket.id;
      const left = owner(file.left),
        right = owner(file.right);
      if (!left || !right || !f.competing.includes(left) || !f.competing.includes(right)) return null;
      requests.push({ ...file, left, right, hazards: f.semantic.hazards });
    }
    return requests.flatMap(f => f.slots).length <= 24 ? requests : null;
  }
  return { capture, plan, parts };
}

export const safePayload = text =>
  Buffer.byteLength(text) <= 96000 && !unsafe(text.replaceAll('\\"', '"').replaceAll('\\n', '\n'));
export function validateDraft(requests, raw) {
  if (raw?.status !== 'proposed' || !Array.isArray(raw.edits) || Object.keys(raw).sort().join(',') !== 'edits,status')
    return null;
  const needed = requests.flatMap(file => file.slots);
  if (!needed.length || raw.edits.length !== needed.length) return null;
  const edits = new Map();
  for (const edit of raw.edits) {
    if (
      !edit ||
      Object.keys(edit).sort().join(',') !== 'code,id' ||
      typeof edit.code !== 'string' ||
      typeof edit.id !== 'string' ||
      edits.has(edit.id)
    )
      return null;
    const slot = needed.find(s => s.id === edit.id);
    if (
      !slot ||
      !edit.code.trim() ||
      !edit.code.endsWith('\n') ||
      unsafe(edit.code) ||
      Buffer.byteLength(edit.code) > 24576 ||
      /(?:^|\n)\s*(?:#(?:sourceLocation|externalMacro)|@(?:unittest\.)?skip|(?:sys\.)?exit\s*\(|os\._exit\s*\()/.test(
        edit.code
      )
    )
      return null;
    edits.set(edit.id, edit.code);
  }
  if (Buffer.byteLength(JSON.stringify(raw)) > 128000) return null;
  // A wholesale choice of one input is not evidence that the two
  // implementations have been reconciled.
  for (const file of requests) {
    if (['base', 'left', 'right'].some(side => file.slots.every(s => s[side].trim() === edits.get(s.id).trim())))
      return null;
  }
  return requests.map(f => ({
    key: f.key,
    path: f.path,
    edits: f.slots.map(({ index, id }) => ({ index, code: edits.get(id) }))
  }));
}

export function replayDraft({ files, dependencies }) {
  const used = new Set();
  function repair(part) {
    const key = binding(part);
    const file = files.find(f => f.key === key && f.path === part.path);
    if (!file) return;
    const edits = [...(file.patches ?? []), ...(file.patch ? [file.patch] : [])];
    const original = part.pieces.slice();
    const limits = new Map();
    for (const { index, start, length, sha256, replacement } of edits.sort((a, b) => b.start - a.start)) {
      const piece = part.pieces[index];
      if (
        !piece ||
        digest(original[index]) !== sha256 ||
        start < 0 ||
        start + length > (limits.get(index) ?? piece.length)
      )
        throw Error('Function context changed.');
      part.pieces[index] = piece.slice(0, start) + replacement + piece.slice(start + length);
      limits.set(index, start);
    }
    const slices = new Map();
    for (const { first, last, prefix, suffix, sha256 } of file.bodies ?? []) {
      if (
        first < 0 ||
        last < first ||
        last >= part.changes.length ||
        digest(JSON.stringify(part.pieces.slice(first, last + 2))) !== sha256
      )
        throw Error('Function context changed.');
      for (let i = first; i <= last + 1; i++) {
        const span = slices.get(i) ?? { start: 0, end: part.pieces[i].length };
        if (i === first) span.end -= prefix;
        else if (i === last + 1) span.start += suffix;
        else span.end = 0;
        if (span.start > span.end) throw Error('Overlapping function bodies.');
        slices.set(i, span);
      }
    }
    for (const [i, { start, end }] of slices) part.pieces[i] = part.pieces[i].slice(start, end);
    used.add(key);
    return file.edits.map(e => [e.index, e.code]);
  }
  return { repair, dependencies, complete: () => used.size === files.length };
}

export async function saveDraft(dataDir, record) {
  const root = await realpath(dataDir);
  const dir = join(root, 'conflict-drafts');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if ((await realpath(dir)) !== dir) throw fail('Invalid draft directory.', 409);
  const bytes = JSON.stringify(record, null, 2);
  const key = digest(bytes);
  await writeFile(join(dir, key + '.json'), bytes, { mode: 0o600, flag: 'wx' });
  return key;
}

export async function loadDraft(dataDir, key) {
  if (!/^[a-f0-9]{64}$/.test(key)) throw fail('Draft unavailable.', 404);
  const bytes = await readFile(await confined(await realpath(dataDir), 'conflict-drafts/' + key + '.json'));
  if (digest(bytes) !== key) throw fail('Draft changed.', 409);
  return JSON.parse(bytes.toString());
}
