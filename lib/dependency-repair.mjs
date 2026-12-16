import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { digest } from './conflict-draft.mjs';
import { isSensitivePath } from './sensitive-paths.mjs';

const exec = promisify(execFile);
const numbers = text => Array.from(text.matchAll(/(['"])([0-9]{1,9})\1/g), m => m[2]);
const references = (text, id) =>
  text.split('\n').flatMap((line, i) =>
    numbers(line)
      .filter(v => v === id)
      .map(() => i + 1)
  );
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Only a parsed closure in a smoke check qualifies. Text inside a Swift
// comment or a multi-line HTML literal cannot establish a reference.
async function swiftReferences(source, lines, dir, signal) {
  const name = 'references.swift';
  const content = source.split('\n');
  if (
    !lines.every(n =>
      /^\s*guard let \w+ = \w+\.first\(where: \{ \$0\.(?:uid|id) == "\d+" \}\) else \{\s*$/.test(content[n - 1])
    )
  )
    return false;
  await writeFile(join(dir, name), source, { mode: 0o600 });
  const { stdout } = await exec('/usr/bin/swiftc', ['-frontend', '-dump-parse', name], {
    cwd: dir,
    env: { PATH: '/usr/bin:/bin', HOME: dir },
    timeout: 3500,
    maxBuffer: 12 * 1024 * 1024,
    signal
  });
  const parsed = new Set(
    [...stdout.matchAll(/\(declref_expr .*decl="[^"\n]*\.smoke\w*\([^"\n]*\.\$0@references\.swift:(\d+):/gi)].map(m =>
      Number(m[1])
    )
  );
  return lines.every(n => parsed.has(n));
}

// A plan never receives arbitrary replacement text. It can only renumber
// one new literal identity across the originating ticket's verified copies.
export async function planDependencies(parts, requests, entries, project, dir, signal, readText) {
  const collisions = [...parts.values()].flatMap(part =>
    part.changes.filter(c => c.hazard === 'key').map(c => ({ part, ref: c.fixture }))
  );
  if (collisions.length !== 1 || !collisions[0].ref) return null;
  const { part, ref } = collisions[0];
  const from = ref.value;
  const origin = requests.find(f => f.path === part.path);
  const ticketId = ref.side === 1 ? origin.left : origin.right;
  const peerId = ref.side === 1 ? origin.right : origin.left;
  const used = new Set();
  const updates = [];
  const reserve = source => {
    for (const n of numbers(source)) used.add(n);
  };
  let size = 0;
  for (const entry of entries) {
    for (const item of entry.changes) {
      if (!/\.(?:py|swift)$/.test(item.path)) continue;
      if (isSensitivePath(item.path)) return null;
      const bytes = await readText(entry.tree, item.path, item.after, item.mode);
      if (!bytes || (size += bytes.length) > 8 * 1024 * 1024) return null;
      const source = bytes.toString();
      reserve(source);
      if (
        entry.ticket.id !== ticketId &&
        entry.ticket.id !== peerId &&
        parts.has(item.path) &&
        numbers(source).includes(from)
      )
        return null;
      if (entry.ticket.id !== ticketId) continue;
      const lines = references(source, from);
      if (!lines.length) continue;
      const file = requests.find(f => f.path === item.path);
      const input = parts.get(item.path);
      if (!file || !input || ![file.left, file.right].includes(peerId) || ![file.left, file.right].includes(ticketId)) {
        // Unchanged references already in the base (e.g. unrelated tests)
        // are not owned by either side. Never change those files.
        const base = item.before && (await readText(project.path, item.path, item.before, item.baseMode));
        const context = s => s.split('\n').filter(l => numbers(l).includes(from));
        if (!base || !same(context(source), context(base.toString()))) return null;
        continue;
      }
      const side = file.left === ticketId ? 1 : 2;
      if (digest(input.inputs[side]) !== item.after || numbers(input.inputs[0].toString()).includes(from)) return null;
      if (item.path === part.path) {
        if (!same(lines, ref.lines)) return null;
      } else if (!item.path.endsWith('.swift') || !(await swiftReferences(source, lines, dir, signal))) return null;
      const peer = input.inputs[3 - side].toString();
      updates.push({
        path: item.path,
        before: item.after,
        base: item.before,
        peer: digest(input.inputs[3 - side]),
        source,
        lines,
        peerText: peer
      });
    }
  }
  if (!updates.some(u => u.path === part.path) || updates.reduce((n, u) => n + u.lines.length, 0) > 32) return null;
  let next = Number(from) + 1;
  while (used.has(String(next))) next++;
  const to = String(next);
  const files = updates.map(({ source, peerText, ...u }) => {
    const replaced = renumber(source, from, to);
    const contexts = referenceContexts(replaced + '\n' + peerText, { from, to, alias: ref.alias });
    return { ...u, after: digest(replaced), contexts };
  });
  return { ticketId, peerId, from, to, alias: ref.alias, files };
}

export function renumber(source, from, to) {
  return source.replaceAll("'" + from + "'", "'" + to + "'").replaceAll('"' + from + '"', '"' + to + '"');
}

// Preserve the lines that use either identity, including the alias
// declaration. Comparing counts alone misses swaps or deleted selectors
// replaced by comments. Store only digests, never source excerpts.
function referenceContexts(text, { from, to, alias }) {
  return text
    .split('\n')
    .filter(line => line.includes(alias) || numbers(line).some(n => n === from || n === to))
    .map(line => digest(line.trim()))
    .sort();
}
export function verifyReferences(text, plan, file) {
  return same(referenceContexts(text, plan), file.contexts);
}
