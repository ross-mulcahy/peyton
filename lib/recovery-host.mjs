// Operator-only entry point. Never load a permit via HTTP, a ticket, a backup,
// an environment variable or workspace discovery. A permit authorises real
// local code, including its transitive inputs, for an explicit bounded number of invocations.
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, open, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, isAbsolute, normalize } from 'node:path';
import { homedir, tmpdir } from 'node:os';

const hash = b => createHash('sha256').update(b).digest('hex');
const invalid = () => new Error('Local verifier approval is missing, expired or changed.');
const safe = name =>
  typeof name === 'string' &&
  name.length < 512 &&
  !isAbsolute(name) &&
  normalize(name) === name &&
  !name.split('/').some(s => !s || s === '.' || s === '..');
async function regular(path, max) {
  if ((await realpath(path)) !== path) throw invalid();
  const info = await stat(path);
  if (!info.isFile() || info.size > max) throw invalid();
  return readFile(path);
}
async function stage(permit, root, signal) {
  let total = 0;
  for (const [name, sha] of Object.entries(permit.files)) {
    signal.throwIfAborted();
    if (!safe(name)) throw invalid();
    const bytes = await regular(join(permit.root, name), 128 * 1024 * 1024);
    total += bytes.length;
    if (total > 2 * 1024 ** 3 || hash(bytes) !== sha) throw invalid();
    const dest = join(root, name);
    await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
    await writeFile(dest, bytes, { flag: 'wx', mode: 0o600 });
  }
}
async function invoke(root, permit, tool, out, signal) {
  const compare = tool.fact === 'transition';
  if (!safe(tool.script) || !permit.files[tool.script] || !tool.script.endsWith('.sh')) throw invalid();
  signal.throwIfAborted();
  const args = compare ? [permit.identitySha1, out] : [];
  const data = await new Promise((resolve, reject) => {
    const child = spawn('/bin/bash', [join(root, tool.script), ...args], {
      cwd: root,
      detached: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: {
        PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
        HOME: homedir(),
        LANG: 'en_US.UTF-8',
        PYTHONNOUSERSITE: '1',
        PYTHONDONTWRITEBYTECODE: '1'
      }
    });
    let text = '',
      stopping = false,
      kill;
    const terminate = sig => {
      if (child.pid)
        try {
          process.kill(-child.pid, sig);
        } catch {
          /* exited */
        }
    };
    const stop = () => {
      if (stopping) return;
      stopping = true;
      terminate('SIGTERM');
      kill = setTimeout(() => terminate('SIGKILL'), 3000);
    };
    signal.addEventListener('abort', stop, { once: true });
    child.stdout.on('data', bytes => {
      if (!compare && !stopping) {
        text += bytes.toString();
        if (text.length > 16384) stop();
      }
    });
    child.once('error', () => reject(invalid()));
    child.once('close', code => {
      clearTimeout(kill);
      signal.removeEventListener('abort', stop);
      if (stopping || code !== 0 || signal.aborted) reject(invalid());
      else resolve(text);
    });
  });
  return JSON.parse(compare ? (await regular(join(out, 'evidence.json'), 16384)).toString() : String(data));
}

// A separately supplied SHA-256 binds the exact reviewed manifest. Claim
// each method before staging so interruption or restart cannot repeat it.
export async function localVerifiers(path, sha) {
  if (!isAbsolute(path)) throw invalid();
  const content = await regular(path, 4 * 1024 * 1024);
  const info = await stat(path);
  if (!sha || hash(content) !== sha || info.uid !== process.getuid() || (info.mode & 0o077) !== 0) throw invalid();
  const permit = JSON.parse(content.toString());
  const expiry = Date.parse(permit.expiresAt);
  if (
    !(expiry > Date.now() && expiry <= Date.now() + 86400000) ||
    !isAbsolute(permit.root) ||
    !permit.files ||
    Object.keys(permit.files).length > 20000 ||
    !Array.isArray(permit.tools) ||
    permit.tools.length > 8
  )
    throw invalid();
  const grants = [];
  for (const [i, tool] of permit.tools.entries()) {
    if (
      !['transition', 'audit', 'investigation'].includes(tool.fact) ||
      !/^[-a-z0-9]{1,48}$/.test(tool.method) ||
      (tool.fact === 'transition' && !/^[a-f0-9]{40}$/i.test(permit.identitySha1))
    )
      throw invalid();
    const claim = path + '.' + sha + '.' + i + '.used';
    const maxUses = tool.maxUses === undefined ? 1 : tool.maxUses;
    if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 8) throw invalid();
    // Keep the original one-shot claim name. Only a successful, independently
    // validated invocation unlocks the next slot in an explicit repeat grant.
    const exists = file =>
      stat(file).then(
        () => true,
        e => {
          if (e.code !== 'ENOENT') throw e;
          return false;
        }
      );
    const slot = n => (n ? claim + '.' + n : claim);
    let index = 0;
    while (index < maxUses && (await exists(slot(index)))) {
      if (!(await exists(slot(index) + '.passed'))) {
        index = maxUses;
        break;
      }
      index++;
    }
    const available = () => index < maxUses && Date.now() < expiry;
    grants.push({
      ...permit,
      method: tool.method,
      fact: tool.fact,
      controls: tool.controls,
      locations: tool.locations,
      expected: tool.expected,
      available,
      async execute(signal, validate = undefined) {
        if (!available()) return { unavailable: true };
        const current = index;
        index = maxUses;
        const handle = await open(slot(current), 'wx', 0o600);
        await handle.close();
        const temp = await realpath(await mkdtemp(join(tmpdir(), 'peyton-verifier-')));
        const root = join(temp, 'work'),
          out = join(temp, 'results');
        try {
          await mkdir(out, { mode: 0o700 });
          await stage(permit, root, signal);
          const info = await stat(path);
          if (
            Date.now() >= expiry ||
            info.uid !== process.getuid() ||
            (info.mode & 0o077) !== 0 ||
            hash(await regular(path, 4 * 1024 * 1024)) !== sha
          )
            throw invalid();
          const result = await invoke(root, permit, tool, out, signal);
          if (current + 1 < maxUses && !signal.aborted && validate?.(result)?.status === 'passed') {
            await writeFile(slot(current) + '.passed', '', { flag: 'wx', mode: 0o600 });
            index = current + 1;
          }
          return result;
        } finally {
          await rm(temp, { recursive: true, force: true });
        }
      }
    });
  }
  return grants;
}
