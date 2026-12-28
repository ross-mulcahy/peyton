// Service-local dispatch journal. No workspace records, exported snapshots,
// arguments, worker logs or prompts may contain receipt capabilities.
import { createHash, createHmac, randomBytes } from 'node:crypto';
import {
  constants,
  closeSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const lifetime = 32 * 60000;
const invalid = () => Error('Private worker dispatch journal unavailable.');
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function location(root, { run, artifactDir }) {
  if (!run.id || !Number.isFinite(Date.parse(run.startedAt))) throw invalid();
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const info = lstatSync(root);
  if (
    !info.isDirectory() ||
    info.uid !== process.getuid() ||
    (info.mode & 0o777) !== 0o700 ||
    realpathSync(root) !== root
  )
    throw invalid();
  return join(root, digest([artifactDir, run.id]));
}

// Never persist the SSH lookup key itself. Derive a single-use key from the
// random seed and the precise original run, release, pool, alias and source.
function key(request, binding, seed) {
  const { run, directory, artifactDir } = request;
  const {
    id,
    startedAt,
    projectId,
    ticketId,
    missionId,
    queueId,
    revision,
    phaseId,
    phaseName,
    context,
    provider,
    model,
    effort,
    tokenAllowance
  } = run;
  return createHmac('sha256', seed)
    .update(
      JSON.stringify([
        binding,
        directory,
        artifactDir,
        id,
        startedAt,
        projectId,
        ticketId,
        missionId,
        queueId,
        revision,
        phaseId,
        phaseName,
        context,
        provider,
        model,
        effort,
        tokenAllowance
      ])
    )
    .digest('hex');
}

function remove(path) {
  try {
    unlinkSync(path);
  } catch {
    /* Also pruned on the next dispatch. */
  }
}

export function workerJournal(root = join(homedir(), '.peyton-worker-journal')) {
  return {
    prepare(request, binding) {
      const file = location(root, request);
      for (const name of readdirSync(root)) {
        if (!/^[a-f0-9]{64}$/.test(name)) continue;
        const path = join(root, name);
        try {
          if (lstatSync(path).mtimeMs <= Date.now() - lifetime) remove(path);
        } catch {
          /* Another slot finished. */
        }
      }
      const seed = randomBytes(32).toString('hex');
      const receipt = key(request, binding, seed);
      return {
        receipt,
        // Called synchronously after the authenticated handshake, before
        // writing the first byte to the guest. Never overwrite another turn.
        save() {
          const fd = openSync(file, 'wx', 0o600);
          try {
            writeFileSync(fd, JSON.stringify({ seed, worker: binding.worker, check: digest(receipt) }));
            fsyncSync(fd);
          } finally {
            closeSync(fd);
          }
        },
        clear: () => remove(file)
      };
    },
    read(request, binding) {
      const file = location(root, request);
      const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = fstatSync(fd);
        const age = Date.now() - Date.parse(request.run.startedAt);
        if (
          !stat.isFile() ||
          stat.uid !== process.getuid() ||
          (stat.mode & 0o777) !== 0o600 ||
          stat.nlink !== 1 ||
          stat.size > 256 ||
          age < 0 ||
          age >= lifetime
        )
          throw invalid();
        const { seed, worker, check } = JSON.parse(readFileSync(fd, 'utf8'));
        if (typeof seed !== 'string' || !/^[a-f0-9]{64}$/.test(seed) || !Number.isSafeInteger(worker)) throw invalid();
        const receipt = key(request, { ...binding, worker }, seed);
        if (check !== digest(receipt)) throw invalid();
        return { worker, receipt, clear: () => remove(file) };
      } finally {
        closeSync(fd);
      }
    }
  };
}
