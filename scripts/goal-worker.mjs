// One authenticated SSH channel, one coding turn or a reply lookup.
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { codexStatus, runCodex } from '../lib/workers.mjs';
import { efforts } from '../lib/planning.mjs';
import { frameLimit, releaseHash } from '../lib/goal-worker.mjs';
import {
  readReceipt,
  saveReceipt,
  validReceipt,
  awaitTurn,
  beginTurn,
  disconnectGraceMs
} from '../lib/goal-worker-receipt.mjs';
import { packTree, transferText, unpackTree } from '../lib/goal-worker-tree.mjs';

process.env.PATH = process.env.PATH + ':/usr/local/bin';
process.umask(0o077);
const controller = new AbortController();
const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(1800000)]);
const abort = () => controller.abort();
const stop = new AbortController();
let durable = false,
  disconnected = false;
function disconnect() {
  if (!durable) return abort();
  if (disconnected) return;
  disconnected = true;
  setTimeout(abort, disconnectGraceMs).unref();
}
for (const name of ['SIGTERM', 'SIGINT']) process.once(name, abort);
process.on('SIGHUP', disconnect);
process.stdout.on('error', disconnect);
process.stdin.on('error', disconnect);
process.stdin.on('end', disconnect);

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
      // The only valid follow-up on an open channel is cancellation.
      process.stdin.once('data', chunk => {
        if (chunk.toString() === '!') stop.abort();
        abort();
      });
      wait.removeEventListener('abort', cancel);
      resolve(null);
    }
    process.stdin.on('data', read);
  });
  const bytes = Buffer.concat(chunks);
  if (bytes.indexOf(10) !== bytes.length - 1) throw Error();
  const job = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (Object.hasOwn(job, 'recover')) {
    if (!validReceipt(job.recover) || Object.keys(job).length !== 1) throw Error();
    return job;
  }
  if (
    !validReceipt(job.receipt) ||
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
  process.stdout.write(JSON.stringify({ ready: hash, receipts: true }) + '\n');
  const job = await readInput();
  if (job.recover) {
    await awaitTurn(job.recover, signal, stop.signal);
    signal.throwIfAborted();
    return readReceipt(job.recover, hash, frameLimit);
  }
  if (job.finishBy !== undefined) {
    if (!Number.isSafeInteger(job.finishBy) || job.finishBy <= Date.now()) throw Error();
    setTimeout(abort, Math.min(job.finishBy - Date.now(), 1800000)).unref();
  }
  const frames = [];
  let size = 0;
  const scratch = await mkdtemp(join(await realpath(tmpdir()), 'peyton-goal-worker-'));
  const directory = join(scratch, 'source');
  let done;
  try {
    if (job.finishBy !== undefined) {
      done = await beginTurn(job.receipt, abort);
      durable = true;
    }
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
        size += Buffer.byteLength(line) + 1;
        if (size > frameLimit || !transferText(line)) return abort();
        frames.push(line);
        if (!disconnected) process.stdout.write(line + '\n');
      }
    });
    signal.throwIfAborted();
    const line = JSON.stringify({ result, tree: await packTree(directory), base: job.tree.hash });
    if (!transferText(JSON.stringify(result)) || size + Buffer.byteLength(line) + 1 > frameLimit) throw Error();
    signal.throwIfAborted();
    frames.push(line);
    // Complete the private receipt before beginning the return transfer.
    // If temporary storage is unavailable, the original SSH reply still works.
    await saveReceipt(job.receipt, hash, frames.join('\n'), frameLimit).catch(() => {});
    return line;
  } finally {
    try {
      await done?.();
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
}

try {
  const response = await main();
  signal.throwIfAborted();
  if (!disconnected) process.stdout.write(response + '\n');
} catch {
  process.exitCode = 1;
} finally {
  process.stdin.destroy();
}
