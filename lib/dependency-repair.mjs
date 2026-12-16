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
  const files = [];
  for (const { source, peerText, ...u } of updates) {
    const replaced = renumber(source, from, to);
    const entries = u.path.endsWith('.py');
    const ids = { from, to, alias: ref.alias };
    const contexts = entries
      ? await mappingContexts([replaced, peerText], ids, dir, signal)
      : referenceContexts(replaced + '\n' + peerText, ids);
    files.push({ ...u, after: digest(replaced), contexts, entries });
  }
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
// Semantic dictionary merging can split a row containing several entries.
// Compare simple lists by owner, key and ordered elements, leaving all
// other references (including comments and strings) under the line check.
const entriesScript = String.raw`
import ast, json, pathlib
data=json.loads(pathlib.Path('reference-input.json').read_text(encoding='utf-8'))
values={data['from'],data['to']}
alias=data['alias']
def relevant(n):
    return ((isinstance(n,ast.Constant) and n.value in values) or
            (isinstance(n,ast.Name) and n.id==alias))
result=[]
for source in data['sources']:
    tree=ast.parse(source)
    parents={c:p for p in ast.walk(tree) for c in ast.iter_child_nodes(p)}
    lines=source.split('\n')
    skip=set()
    entries=[]
    for stmt in ast.walk(tree):
        if not (isinstance(stmt,ast.Assign) and len(stmt.targets)==1 and
                isinstance(stmt.targets[0],ast.Name) and isinstance(stmt.value,ast.Dict)): continue
        owner=[stmt.targets[0].id]
        parent=stmt
        while parent in parents:
            parent=parents[parent]
            if isinstance(parent,(ast.ClassDef,ast.FunctionDef,ast.AsyncFunctionDef)): owner.append(parent.name)
        rows={}
        for k,v in zip(stmt.value.keys,stmt.value.values):
            if k is None: continue
            rows.setdefault(k.lineno,[]).append((k,v))
        for line,items in rows.items():
            if line<=stmt.lineno or line>=stmt.end_lineno: continue
            if not all(isinstance(k,ast.Constant) and isinstance(k.value,str)
                       and isinstance(v,ast.List) and v.end_lineno==line
                       and all(isinstance(x,(ast.Name,ast.Constant)) for x in v.elts) for k,v in items): continue
            raw=lines[line-1].encode('utf-8')
            if raw[:items[0][0].col_offset].strip() or raw[items[-1][1].end_col_offset:].strip() not in (b'',b','): continue
            if b'#' in raw: continue
            for k,v in items:
                if relevant(k) or any(map(relevant,v.elts)):
                    entries.append([owner,k.value,ast.dump(v)])
                    skip.add(line-1)
    result.append(dict(skip=sorted(skip),entries=entries))
print(json.dumps(result))
`;
async function mappingContexts(sources, { from, to, alias }, dir, signal) {
  await writeFile(join(dir, 'reference-input.json'), JSON.stringify({ sources, from, to, alias }), { mode: 0o600 });
  const { stdout } = await exec('/usr/bin/python3', ['-I', '-S', '-B', '-c', entriesScript], {
    cwd: dir,
    env: { PATH: '/usr/bin:/bin', HOME: dir },
    timeout: 3000,
    maxBuffer: 1024 * 1024,
    signal
  });
  const hashes = [];
  const records = JSON.parse(stdout);
  if (records.length !== sources.length) throw Error('Missing reference evidence.');
  for (const [i, record] of records.entries()) {
    for (const entry of record.entries) hashes.push(digest('entry:' + JSON.stringify(entry)));
    const skip = new Set(record.skip);
    const rest = sources[i]
      .split('\n')
      .filter((_, j) => !skip.has(j))
      .join('\n');
    hashes.push(...referenceContexts(rest, { from, to, alias }));
  }
  return hashes.sort();
}
export async function verifyReferences(text, plan, file, dir, signal) {
  const result = file.entries ? await mappingContexts([text], plan, dir, signal) : referenceContexts(text, plan);
  return same(result, file.contexts);
}
