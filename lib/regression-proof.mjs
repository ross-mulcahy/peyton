import { cp, mkdir, mkdtemp, rm, writeFile, lstat, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { constants } from 'node:fs';
import { join, relative, resolve, isAbsolute, dirname } from 'node:path';
import { readArtifact } from './artifacts.mjs';
import { isSensitivePath } from './sensitive-paths.mjs';
import { testRunSignal } from './test-integrity.mjs';

// Optional owner-configured red-on-base check. All experiments happen in a disposable
// copy; no reset, checkout or write to the real working files is involved.
export async function regressionProof({ root, config, baselineRun, dataDir, command, signal, workspace, onEvent }) {
  if (!baselineRun?.regressionBaseline?.complete || !baselineRun.regressionBaseline.files.length)
    return { status: 'unproven', reason: 'No complete before-run implementation snapshot is available.' };
  const temporary = await realpath(await mkdtemp(join(tmpdir(), 'peyton-regression-'))),
    copy = join(temporary, 'project'),
    baseCopy = join(temporary, 'base');
  let files = 0,
    bytes = 0;
  try {
    await cp(root, copy, {
      recursive: true,
      mode: constants.COPYFILE_FICLONE,
      filter: async source => {
        if (signal.aborted) throw Error('Cancelled');
        const path = relative(root, source);
        if (path && (isSensitivePath(path) || /(?:^|\/)(?:\.git|\.peyton-test-output)(?:\/|$)/.test(path)))
          return false;
        const info = await lstat(source);
        if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory())) return false;
        if (info.isFile()) {
          files++;
          bytes += info.size;
        }
        if (files > 50000 || bytes > 256 * 1024 * 1024)
          throw Error('Disposable regression copy exceeds its 50,000-file / 256 MB limit.');
        return true;
      }
    });
    await cp(copy, baseCopy, { recursive: true, mode: constants.COPYFILE_FICLONE });
    const run = folder =>
      command(config.argv, {
        root: folder,
        output: temporary,
        signal,
        workspace,
        onEvent,
        timeoutSeconds: config.timeoutSeconds
      });
    for (const file of baselineRun.regressionBaseline.files) {
      const path = resolve(baseCopy, file.path),
        local = relative(baseCopy, path);
      if (!local || local.startsWith('..') || isAbsolute(local) || isSensitivePath(local))
        throw Error('Unsafe regression baseline path.');
      if (file.artifactId === null) await rm(path, { force: true, recursive: true });
      else {
        const { artifact, bytes } = await readArtifact(dataDir, baselineRun, file.artifactId);
        if (artifact.kind !== 'baseline' || artifact.path !== file.path) throw Error('Mismatched regression baseline.');
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        await writeFile(path, bytes, { mode: 0o600 });
      }
    }
    const tip = await run(copy);
    if (!tip.passed || testRunSignal(tip.log).status !== 'observed')
      return {
        status: 'unproven',
        reason: 'The configured regression command did not report passing tests on the delivered implementation.'
      };
    const base = await run(baseCopy);
    const proven =
      !base.passed &&
      Number.isInteger(base.exitCode) &&
      base.exitCode !== 0 &&
      !base.error &&
      testRunSignal(base.log).status !== 'zero';
    return {
      status: proven ? 'proven' : 'unproven',
      tipExitCode: tip.exitCode,
      baseExitCode: base.exitCode,
      reason: proven
        ? 'The configured tests passed with the delivered implementation and failed with before-run implementation files.'
        : 'The configured tests did not demonstrate a failure against the before-run implementation.',
      limitation:
        'Shows a red-on-base difference for this command, not the cause of the failure or complete requirement coverage.'
    };
  } catch (error) {
    if (signal.aborted) throw error;
    return { status: 'unproven', reason: String(error.message).slice(0, 500) };
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
