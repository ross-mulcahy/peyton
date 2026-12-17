// Trusted, path-scoped scanner. No project programs, dynamic patterns or shell.
// Only aggregate counts can leave this module.
import { open, lstat, realpath, readdir } from 'node:fs/promises';
import { constants } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, basename, extname } from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';

const field =
  /(?:access[_ -]?token|refresh[_ -]?token|id[_ -]?token|token|(?:app[_ -]?)?password|(?:google[_ -]?)?client[_ -]?secret|sign[_ -]?in[_ -]?secret|secret)/i;
const key = new RegExp('^' + field.source + '$', 'i');
const assignment = new RegExp(
  String.raw`\b(${field.source})["']?[ \t]{0,16}[:=][ \t]{0,16}(?:(?:[br]{1,2}|#+)?("(?:[^"\\\r\n\x00]|\\[^\r\n\x00])+"|'(?:[^'\\\r\n\x00]|\\[^\r\n\x00])+')|[a-z0-9_./+\-]{2,})`,
  'gi'
);
const token = /(?<![A-Za-z0-9_])(?:(?:ya29\.|1\/\/|GOCSPX-)[a-zA-Z0-9_-]{16,}|Bearer[ \t]+[A-Za-z0-9._~+/-]{16,})/g;
const formats = s => (s.match(token) ?? []).length;
export function countLiterals(bytes, source = false, exceptions = []) {
  const text = bytes.toString('latin1');
  let count = formats(text);
  for (const [, name, literal] of text.matchAll(assignment)) {
    if (!literal && source) continue;
    if (literal && exceptions.length) {
      const label = createHash('sha256')
        .update(name.toLowerCase() + '\0' + literal.slice(1, -1))
        .digest('hex');
      if (exceptions.includes(label)) continue;
    }
    count++;
  }
  return count;
}
function plistCount(value) {
  if (Array.isArray(value)) return value.reduce((n, x) => n + plistCount(x), 0);
  if (value && typeof value === 'object')
    return Object.entries(value).reduce(
      (n, [k, x]) => n + (key.test(k) && typeof x === 'string' && x ? 1 : plistCount(x)),
      0
    );
  return typeof value === 'string' ? formats(value) : 0;
}
async function inspectPlist(bytes, signal) {
  // Decode data and date entries unsupported by plutil's JSON output.
  const decoder = `import sys,json,plistlib
def convert(v):
    return v.decode("latin1") if isinstance(v,bytes) else v.isoformat()
print(json.dumps(plistlib.loads(sys.stdin.buffer.read()), default=convert))`;
  const value = await new Promise((ok, bad) => {
    const child = execFile(
      '/usr/bin/python3',
      ['-I', '-B', '-c', decoder],
      { timeout: 10000, signal, maxBuffer: 16000000, env: {} },
      (err, data) => {
        try {
          if (err) throw err;
          ok(JSON.parse(data));
        } catch {
          bad(Error('Unreadable preferences.'));
        }
      }
    );
    child.stdin.on('error', () => {});
    child.stdin.end(bytes);
  });
  return plistCount(value);
}
async function scan(root, allowed, signal) {
  const counts = { files: 0, candidates: 0, missing: 0, readErrors: 0, symlinksSkipped: 0 };
  let total = 0;
  const visit = async path => {
    signal.throwIfAborted();
    try {
      const s = await lstat(path);
      if (s.isSymbolicLink() || (await realpath(path)) !== path) {
        counts.symlinksSkipped++;
        return;
      }
      if (s.isDirectory()) {
        if (root.endsWith('.plist')) {
          counts.readErrors++;
          return;
        }
        const names = await readdir(path);
        for (const entry of names) await visit(join(path, entry));
        if ((await lstat(path)).mtimeMs !== s.mtimeMs) counts.readErrors++;
        return;
      }
      total += s.size;
      if (!s.isFile() || s.nlink !== 1 || s.size > 128 * 1024 ** 2 || total > 4 * 1024 ** 3 || counts.files >= 50000) {
        counts.readErrors++;
        return;
      }
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const f = await file.stat();
        if (f.ino !== s.ino || f.dev !== s.dev || f.size !== s.size || (await realpath(path)) !== path) {
          counts.readErrors++;
          return;
        }
        const data = await file.readFile();
        if (data.length !== s.size || (await file.stat()).mtimeMs !== s.mtimeMs) counts.readErrors++;
        const rel = relative(root, path);
        counts.candidates += path.endsWith('.plist')
          ? await inspectPlist(data, signal)
          : countLiterals(
              data,
              !!allowed && /\.(swift|py)$/.test(path),
              allowed?.[rel] ?? allowed?.[basename(path)] ?? allowed?.[extname(path)] ?? []
            );
        counts.files++;
      } finally {
        await file.close();
      }
    } catch (error) {
      if (path === root && error.code === 'ENOENT') counts.missing++;
      else counts.readErrors++;
    }
  };
  await visit(root);
  signal.throwIfAborted();
  return counts;
}
export async function auditNative(view, spec, signal) {
  if (
    !/^[a-zA-Z0-9][\w -]{0,99}$/.test(spec.appName) ||
    !/^[a-zA-Z0-9][\w.-]+$/.test(spec.identifier) ||
    view.signing?.bundle !== 'build/' + spec.appName + '.app' ||
    (await realpath(view.path)) !== view.path
  )
    throw Error('Invalid audit scope.');
  const library = join(homedir(), 'Library');
  return {
    build: await scan(join(view.path, 'build'), spec.audit.exceptions, signal),
    logs: await scan(join(library, 'Logs', spec.appName), null, signal),
    preferences: await scan(join(library, 'Preferences', spec.identifier + '.plist'), null, signal)
  };
}
