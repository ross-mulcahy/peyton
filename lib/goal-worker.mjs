import { lookupLimitMs } from './goal-worker-receipt.mjs';
import { workerJournal } from './goal-worker-journal.mjs';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { leaseAvailable } from './proxmox-lease.mjs';
import { mkdir, writeFile, mkdtemp, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { capabilities } from './providers.mjs';
import { collectSource, scanSource } from './source-repository.mjs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readBuildInfo } from './build-info.mjs';
import { normalizedUsage } from './ai-usage.mjs';
import { workspacePaths } from './ticket-workspace.mjs';
import { needsRiskProbe } from './risk-first.mjs';
import { importTree, packTree, transferText } from './goal-worker-tree.mjs';

function acceptedReply(validate, response, usage, run, base) {
  if (!usage?.inputTokens || usage.inputTokens + usage.outputTokens > run.tokenAllowance || response.base !== base)
    throw failure();
  return validate(response.result, 'execute');
}
async function applyReply({ artifactDir, directory, onImported }, response, result, worker, recovered, signal) {
  await mkdir(artifactDir, { recursive: true, mode: 0o700 });
  await writeFile(join(artifactDir, 'result.json'), JSON.stringify(result), { mode: 0o600 });
  await importTree(directory, response.base, response.tree, signal);
  onImported?.({ worker, recovered, hash: response.tree.hash });
}

export const frameLimit = 32 * 1024 * 1024;
export const releaseHash = () => readBuildInfo(dirname(dirname(fileURLToPath(import.meta.url)))).sourceSha256;
const failure = () =>
  Error('Private goal worker stopped or returned an invalid response. No remote changes were applied.');
const command = '/usr/local/bin/node /opt/peyton/current/scripts/goal-worker.mjs';
const sshOptions = [
  '-T',
  '-oBatchMode=yes',
  '-oStrictHostKeyChecking=yes',
  '-oForwardAgent=no',
  '-oForwardX11=no',
  '-oClearAllForwardings=yes',
  '-oControlPath=none',
  '-oConnectTimeout=8',
  '-oServerAliveInterval=10',
  '-oServerAliveCountMax=2'
];

function eligible({ run, directory, credentials, images }) {
  const { project, ticket } = run.context ?? {};
  return (
    capabilities(run.provider).billing === 'subscription' &&
    capabilities(run.provider).localFiles &&
    run.type === 'execute' &&
    run.queueId &&
    run.missionId &&
    run.allowEdits === true &&
    !run.unit &&
    !run.patchOnly &&
    !run.benchmarkTextOnly &&
    !run.parallelModule &&
    !credentials &&
    !images?.length &&
    Number.isSafeInteger(run.tokenAllowance) &&
    run.tokenAllowance > 0 &&
    project?.workspace === 'personal' &&
    project.goalProject &&
    project.localWorkers &&
    project.isolation === 'ticket' &&
    !project.documentation?.length &&
    !project.permissions?.length &&
    !run.context.projectKnowledge?.documents?.length &&
    !run.context.projectOperation &&
    !run.context.documentation?.length &&
    !run.context.ticketScreenshots?.length &&
    ticket?.goalRunId &&
    !ticket.appConnector &&
    !ticket.liveConfirmation &&
    ticket.workspace === project.workspace &&
    project.id === run.projectId &&
    ticket.projectId === project.id &&
    ticket.id === run.ticketId &&
    /^[a-zA-Z0-9_-]+$/.test(ticket.id) &&
    ticket.workCopy?.status === 'active' &&
    ticket.workCopy.path === directory &&
    directory === project.path &&
    project.projectFolder &&
    directory === workspacePaths('.', project.id, ticket.id, project.projectFolder).tree
  );
}

const interrupted = Symbol('interrupted');

// Reconnection is read-only. Compare every frame already consumed before
// forwarding any missing events so usage and command evidence remain exact.
function exchange(start, host, hash, input, signal, onEvent, canCommit, committed, handshakeMs, frames, recovering) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const child = start('/usr/bin/ssh', [...sshOptions, '--', host, command], {
      env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME },
      stdio: ['pipe', 'pipe', 'ignore']
    });
    let sent = false,
      receipts = false,
      cursor = 0,
      response,
      done = false,
      buffer = '',
      size = 0;
    const abort = () => finish(false);
    const timer = setTimeout(abort, handshakeMs);
    function finish(ok, incompatible = false, lost = false) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      // An explicit stop must be distinguishable from an unexpected EOF.
      // Give SSH a bounded chance to deliver it, even to a waiting lookup.
      if (signal.aborted && sent && receipts && child.stdin.writable && child.exitCode == null) {
        child.stdin.end('!');
        setTimeout(() => {
          if (child.exitCode == null) child.kill('SIGKILL');
        }, 1000).unref();
      } else {
        child.stdin.destroy();
        if (!ok) child.kill('SIGKILL');
      }
      if (signal.aborted) reject(Error('Private goal worker cancelled or timed out.'));
      else if (!sent) resolve(incompatible ? false : null);
      else if (lost && receipts) resolve(interrupted);
      else if (!ok || !response || cursor !== frames.length) reject(failure());
      else resolve(response);
    }
    signal.addEventListener('abort', abort, { once: true });
    child.once('error', abort);
    child.once('close', code => finish(code === 0 && !buffer, false, code === 255 || code === null));
    const brokenPipe = error => finish(false, false, ['EPIPE', 'ECONNRESET'].includes(error.code));
    child.stdin.on('error', brokenPipe);
    child.stdout.on('error', brokenPipe);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (done) return;
      size += Buffer.byteLength(chunk);
      if (size > frameLimit) return abort();
      buffer += chunk;
      try {
        while (!done && buffer.includes('\n')) {
          const index = buffer.indexOf('\n');
          const msg = JSON.parse(buffer.slice(0, index));
          buffer = buffer.slice(index + 1);
          if (!sent) {
            receipts = msg.receipts === true;
            if (!hash || msg.ready !== hash || (recovering && !receipts)) return finish(false, true);
            clearTimeout(timer);
            if (!canCommit()) return finish(false, true);
            sent = true;
            committed();
            signal.throwIfAborted();
            child.stdin.write(input);
            continue;
          }
          if (response) return abort();
          const frame = JSON.stringify(msg);
          const seen = cursor < frames.length;
          if (seen && frames[cursor] !== frame) return abort();
          if (!seen) frames.push(frame);
          cursor++;
          if (msg.event) {
            const event = msg.event;
            if (
              !['usage', 'command_execution', 'file_change', 'todo_list', 'agent_message'].includes(event.type) ||
              typeof event.text !== 'string' ||
              (event.type === 'usage' && !normalizedUsage(event.usage))
            )
              return abort();
            if (!seen) onEvent(event);
          } else if (msg.result && msg.tree) response = msg;
          else return abort();
        }
      } catch {
        abort();
      }
    });
  });
}

// Scan the captured bytes themselves. Neutral filenames keep a generated ignore
// rule, file extension or path from excluding a payload from credential checks.
export async function inspectDispatch({ entries }, prompt, dataDir) {
  const temp = await mkdtemp(join(await realpath(tmpdir()), 'peyton-outgoing-'));
  const folder = join(temp, 'scan');
  try {
    await mkdir(folder, { mode: 0o700 });
    await writeFile(join(folder, 'prompt.md'), prompt, { mode: 0o600 });
    for (const [index, entry] of entries.entries())
      await writeFile(join(folder, index + '.mjs'), entry.path + '\n' + entry.text, { mode: 0o600 });
    const { files } = await collectSource(folder, dataDir);
    if (files.size !== entries.length + 1) throw failure();
    await scanSource(temp, folder);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

// Rotate idle guests, reserving one slot per alias before starting SSH. A guest that fails before the handshake may be skipped;
// after dispatch, a lost reply must never trigger a second unaccounted turn.
/** @param {string} aliases
 * @param {{start?:typeof spawn, timeoutMs?:number, inspect?:typeof inspectDispatch, lease?:typeof import('./proxmox-lease.mjs').leaseWorker, allocate?:typeof leaseAvailable, now?:()=>number, journalRoot?:string}} [options] */
export function createGoalWorkerPool(
  aliases,
  {
    start = spawn,
    timeoutMs = 1800000,
    inspect = inspectDispatch,
    lease,
    allocate,
    now = Date.now,
    journalRoot = undefined
  } = {}
) {
  if (lease && allocate) throw Error('Use only one worker allocation strategy.');
  const hosts = aliases.split(',').map(s => s.trim());
  if (
    hosts.length > 16 ||
    new Set(hosts.map(s => s.toLowerCase())).size !== hosts.length ||
    hosts.some(host => !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/.test(host))
  )
    throw Error('Configure one to sixteen distinct SSH aliases in PEYTON_GOAL_WORKERS.');
  const workers = hosts.map((host, i) => ({ host, id: i + 1, active: false, retryAt: 0, failures: 0 }));
  const journal = workerJournal(journalRoot);
  const binding = (hash, base) => ({ hash, base, hosts, managed: !!(allocate || lease) });
  let pending = 0;
  const status = () => {
    const configured = workers.length;
    const cooling = workers.filter(w => !w.active && w.retryAt > now()).length;
    const active = Math.min(configured - cooling, pending + workers.filter(w => w.active).length);
    return { configured, active, cooling, available: configured - active - cooling };
  };
  const dispatch = async (request, validate) => {
    if (!eligible(request)) return;
    const { run, signal, directory, artifactDir, onEvent } = request;
    signal.throwIfAborted();
    if (!/^(?:[a-zA-Z0-9][a-zA-Z0-9._-]{0,99})?$/.test(run.model ?? '')) return;
    const prompt = request.prompt.replaceAll(directory, '.').replaceAll(run.context.project.projectFolder, '.');
    if (!transferText(prompt) || Buffer.byteLength(prompt) > 512 * 1024) return;
    let base;
    try {
      base = await packTree(directory);
      await inspect(base, prompt, dirname(dirname(artifactDir)));
    } catch {
      return;
    }
    const finishBy =
      request.durable && Number.isSafeInteger(request.deadlineAt)
        ? Math.min(Date.now() + timeoutMs, request.deadlineAt)
        : undefined;
    const message = receipt =>
      JSON.stringify({
        receipt,
        finishBy,
        model: run.model ?? '',
        effort: run.effort,
        tokenAllowance: run.tokenAllowance,
        risk: needsRiskProbe(run.context.ticket, { name: run.phaseName }, true),
        prompt,
        tree: base
      }) + '\n';
    if (Buffer.byteLength(message('0'.repeat(64))) > frameLimit) return;
    const duration = finishBy === undefined ? timeoutMs : finishBy - Date.now();
    if (duration <= 0) throw failure();
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(duration)]);
    deadline.throwIfAborted();
    const end = now() + 120000;
    const attempted = new Set();
    while (!deadline.aborted && now() < end) {
      const candidates = workers.filter(w => !attempted.has(w) && !w.active && w.retryAt <= now());
      if (!candidates.length) break;
      let worker = candidates[0],
        slot;
      const powerDeadline = AbortSignal.any([deadline, AbortSignal.timeout(Math.min(60000, Math.max(1, end - now())))]);
      if (allocate) {
        pending++;
        try {
          slot = await allocate(
            candidates.map(w => w.host),
            powerDeadline
          );
        } finally {
          pending--;
        }
        if (!slot) break;
        worker = candidates.find(w => w.host === slot.host);
        if (!worker || worker.active || worker.retryAt > now()) {
          slot.release(true);
          if (!worker) break;
          attempted.add(worker);
          continue;
        }
      }
      attempted.add(worker);
      workers.push(...workers.splice(workers.indexOf(worker), 1));
      worker.active = true;
      let saved,
        usage,
        sent = false,
        clean = true;
      const cool = () => {
        worker.retryAt = now() + Math.min(600000, 60000 * 2 ** worker.failures++);
      };
      try {
        if (lease) {
          slot = await lease(worker.host, powerDeadline);
          if (!slot) {
            cool();
            continue;
          }
        }
        deadline.throwIfAborted();
        if (slot?.cold)
          onEvent({ type: 'status', text: 'Waiting for private worker ' + worker.id + ' to finish booting.' });
        const hash = releaseHash();
        const entry = request.durable
          ? journal.prepare(request, { ...binding(hash, base.hash), worker: worker.id })
          : null;
        const receipt = entry?.receipt ?? randomBytes(32).toString('hex');
        const input = message(receipt);
        const frames = [];
        const connected = () => !slot?.connected || slot.connected();
        const connect = (recovering = false) =>
          exchange(
            start,
            worker.host,
            hash,
            recovering ? JSON.stringify({ recover: receipt }) + '\n' : input,
            recovering ? AbortSignal.any([deadline, AbortSignal.timeout(finishBy ? lookupLimitMs : 18000)]) : deadline,
            event => {
              if (event.type === 'usage') {
                if (usage) throw failure();
                usage = normalizedUsage(event.usage);
              }
              onEvent(event);
            },
            () => (recovering || now() < end) && connected(),
            () => {
              if (recovering) return;
              if (entry) {
                entry.save();
                saved = entry;
              }
              sent = true;
              request.onRemote?.(true);
            },
            recovering ? 18000 : Math.min(18000, Math.max(1, end - now())),
            frames,
            recovering
          );
        // Only a missing handshake can be a transient boot delay. A
        // mismatched release is definitive even on a newly started host.
        const bootUntil = slot?.cold ? Math.min(end, now() + 60000) : 0;
        let response;
        for (;;) {
          clean = false;
          response = await connect();
          clean = response !== interrupted;
          if (response !== null || now() >= bootUntil) break;
          await sleep(2500, undefined, { signal: deadline });
        }
        const recovered = response === interrupted;
        if (recovered) {
          onEvent({ type: 'status', text: 'Private worker connection interrupted. Waiting for the original turn.' });
          if (!connected()) throw failure();
          response = await connect(true);
          if (!response || response === interrupted || !connected()) throw failure();
          clean = true;
        } else if (!response) {
          cool();
          continue;
        }
        // Pack sequential turns onto warm guests instead of starting
        // another machine on each round-robin pass.
        if (slot) workers.unshift(...workers.splice(workers.indexOf(worker), 1));
        const result = acceptedReply(validate, response, usage, run, base.hash);
        await applyReply(request, response, result, worker.id, recovered, deadline);
        worker.retryAt = worker.failures = 0;
        onEvent({
          type: 'status',
          text:
            'Private goal worker ' +
            worker.id +
            (recovered ? ' recovered' : ' returned') +
            ' verified source for local checks.'
        });
        return result;
      } catch (error) {
        if (sent) {
          worker.retryAt = now() + 33 * 60000;
          throw error;
        }
        if (deadline.aborted) throw error;
        cool();
      } finally {
        saved?.clear();
        worker.active = false;
        try {
          slot?.release(clean || !sent);
        } finally {
          if (sent) request.onRemote?.(false);
        }
      }
    }
    deadline.throwIfAborted();
    onEvent({ type: 'status', text: 'No matching private worker is ready. This turn will run locally.' });
  };
  // This path has no coding input, allocation request or fallback. A broker
  // may still quarantine the interrupted lease. Waiting for the original reply
  // neither asserts ownership of that lease nor changes guest power state.
  async function recover(request, validate) {
    if (!eligible(request)) throw failure();
    const { run, signal, directory, artifactDir } = request;
    signal.throwIfAborted();
    const hash = releaseHash();
    const base = (await packTree(directory)).hash;
    const saved = journal.read(request, binding(hash, base));
    const worker = workers.find(w => w.id === saved.worker);
    if (!worker || worker.active || worker.retryAt > now()) throw failure();
    worker.active = true;
    try {
      const events = [];
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(lookupLimitMs)]);
      const response = await exchange(
        start,
        worker.host,
        hash,
        JSON.stringify({ recover: saved.receipt }) + '\n',
        deadline,
        e => events.push(e),
        () => true,
        () => {},
        18000,
        [],
        true
      );
      if (!response || response === interrupted || (await packTree(directory)).hash !== base) throw failure();
      const prior = (run.events ?? []).filter(e => e.type !== 'status');
      for (const [i, { at, ...event }] of prior.entries()) {
        if (JSON.stringify(events[i]) !== JSON.stringify(event)) throw failure();
      }
      const reported = events.filter(e => e.type === 'usage');
      if (reported.length !== 1 || events.some(e => e.limitReached)) throw failure();
      const usage = normalizedUsage(reported[0].usage);
      const result = acceptedReply(validate, response, usage, run, base);
      let consumed = false;
      return {
        usage,
        base,
        async commit(target) {
          if (
            consumed ||
            target.directory !== directory ||
            target.artifactDir !== artifactDir ||
            target.run.id !== run.id
          )
            throw failure();
          consumed = true;
          target.signal.throwIfAborted();
          for (const [i, event] of events.entries()) target.onEvent(event, i < prior.length);
          await applyReply(target, response, result, worker.id, true, target.signal);
          saved.clear();
          return result;
        }
      };
    } catch {
      worker.retryAt = now() + 33 * 60000;
      throw failure();
    } finally {
      worker.active = false;
    }
  }
  return Object.assign(dispatch, { status, recover });
}

let pool, settings;
function configuredPool() {
  const aliases = process.env.PEYTON_GOAL_WORKERS;
  const elastic = process.env.PEYTON_ELASTIC;
  const config = JSON.stringify([aliases, elastic]);
  if (settings === config) return pool;
  if (pool?.status().active) return;
  settings = config;
  pool = undefined;
  if (!aliases || (elastic !== undefined && !['0', '1'].includes(elastic))) return;
  try {
    if (elastic === '1' && /[_.]/.test(aliases)) return;
    pool = createGoalWorkerPool(aliases, { allocate: elastic === '1' ? leaseAvailable : undefined });
  } catch {
    // Invalid settings must not break snapshots or grant extra slots.
  }
  return pool;
}
export function goalWorkerStatus() {
  return configuredPool()?.status() ?? { configured: 0, active: 0, cooling: 0, available: 0 };
}
export function dispatchGoalWorker(request, validate) {
  if (!eligible(request)) return;
  return configuredPool()?.(request, validate);
}

export function recoverGoalWorker(request, validate) {
  return configuredPool()?.recover(request, validate);
}
