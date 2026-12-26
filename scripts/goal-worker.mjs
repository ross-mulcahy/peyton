// One authenticated SSH channel, one Codex turn. No listener or workspace database.
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { codexStatus, runCodex } from '../lib/workers.mjs';
import { efforts } from '../lib/planning.mjs';
import { frameLimit, releaseHash } from '../lib/goal-worker.mjs';
import { packTree, transferText, unpackTree } from '../lib/goal-worker-tree.mjs';

process.env.PATH = process.env.PATH + ':/usr/local/bin';
process.umask(0o077);
const controller = new AbortController();
const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(1800000)]);
const abort = () => controller.abort();
for (const name of ['SIGHUP', 'SIGTERM', 'SIGINT']) process.once(name, abort);
process.stdout.on('error', abort);
process.stdin.on('error', abort);
process.stdin.on('end', abort);

async function readInput() {
  const wait = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
  const chunks = [];
  let size = 0;
  await new Promise((resolve, reject) => {
    const cancel = () => reject(Error());
    wait.addEventListener('abort', cancel, { once: true });
    function read(chunk) {
      size += chunk.length;
      if (size > frameLimit) {
        process.stdin.off('data', read);
        return cancel();
      }
      chunks.push(chunk);
      if (!chunk.includes(10)) return;
      process.stdin.off('data', read);
      process.stdin.on('data', abort);
      wait.removeEventListener('abort', cancel);
      resolve(null);
    }
    process.stdin.on('data', read);
  });
  const bytes = Buffer.concat(chunks);
  if (bytes.indexOf(10) !== bytes.length - 1) throw Error();
  const job = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (
    !transferText(job.prompt) ||
    Buffer.byteLength(job.prompt) > 512 * 1024 ||
    typeof job.model !== 'string' ||
    !/^(?:[a-zA-Z0-9][a-zA-Z0-9._-]{0,99})?$/.test(job.model) ||
    !efforts.includes(job.effort) ||
    typeof job.risk !== 'boolean' ||
    !Number.isSafeInteger(job.tokenAllowance) ||
    job.tokenAllowance < 1 ||
    job.tokenAllowance > 90000000
  )
    throw Error();
  return job;
}

async function main() {
  const hash = releaseHash();
  if (!hash || !(await codexStatus()).available) throw Error();
  process.stdout.write(JSON.stringify({ ready: hash }) + '\n');
  const job = await readInput();
  const scratch = await mkdtemp(join(await realpath(tmpdir()), 'peyton-goal-worker-'));
  const directory = join(scratch, 'source');
  try {
    await unpackTree(directory, job.tree);
    signal.throwIfAborted();
    const result = await runCodex({
      run: {
        type: 'execute',
        provider: 'codex',
        allowEdits: true,
        model: job.model,
        effort: job.effort,
        tokenAllowance: job.tokenAllowance,
        context: { project: { localWorkers: true }, ticket: { riskFirst: job.risk ? 'probe' : '' } }
      },
      prompt: job.prompt,
      directory,
      artifactDir: join(scratch, 'report'),
      signal,
      onEvent: event => {
        if (event.type === 'session' || event.type === 'error') return;
        if (event.limitReached) abort();
        const line = JSON.stringify({ event }).replaceAll(directory + '/', '');
        if (!transferText(line)) return abort();
        process.stdout.write(line + '\n');
      }
    });
    signal.throwIfAborted();
    const line = JSON.stringify({ result, tree: await packTree(directory), base: job.tree.hash });
    if (!transferText(JSON.stringify(result)) || Buffer.byteLength(line) > frameLimit) throw Error();
    return line;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

try {
  const response = await main();
  signal.throwIfAborted();
  process.stdout.write(response + '\n');
} catch {
  process.exitCode = 1;
} finally {
  process.stdin.destroy();
}
