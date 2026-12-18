import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { checkFailure } from './check-failure.mjs';
import { testRunSignal } from './test-integrity.mjs';
import { heldCommand } from './verification.mjs';
import { fail } from './store.mjs';

export function comparableFailure(f) {
  return (
    f?.repairable &&
    f.kind === 'test' &&
    f.cause === 'assertion failed' &&
    Number.isSafeInteger(f.step) &&
    f.step >= 0 &&
    f.tests?.length === 1 &&
    f.total > 0 &&
    f.failures === 1 &&
    f.errors === 0
  );
}

// Measure aliases on this host. Never infer equivalence by trimming a
// prefix in application code, or expose the actual user or workspace path.
async function layout(output) {
  const alternate = output.startsWith('/private/') ? output.slice('/private'.length) : '';
  return alternate && (await realpath(alternate).catch(() => '')) === output
    ? 'physical path has an equivalent alias without /private'
    : 'no /private alias observed';
}

// Same pinned tree and command in fresh sandboxes. Only the location of
// the disposable output (including HOME and TMPDIR) is deliberately varied.
// These results are diagnostic only. Full checks still run in the original environment.
export async function compareEnvironments({
  failure,
  command,
  checkout,
  dir,
  signal,
  guard,
  run = heldCommand,
  alternateRoot = homedir()
}) {
  if (!comparableFailure(failure) || command?.kind !== 'test') throw fail('No comparable test command.', 409);
  const replay = async (label, base) => {
    guard();
    const root = join(dir, label);
    await checkout(root);
    guard();
    const output = await mkdtemp(join(base, '.peyton-check-'));
    try {
      const location = await layout(output);
      const result = await run(command.argv, {
        root,
        output,
        signal,
        timeoutSeconds: Math.min(120, command.timeoutSeconds)
      });
      guard();
      const tests = testRunSignal(result.log);
      const detail = checkFailure({ kind: 'test', exitCode: result.exitCode, error: result.error }, result.log);
      const matches =
        !result.passed &&
        detail.exitCode === failure.exitCode &&
        detail.repairable &&
        detail.cause === failure.cause &&
        detail.tests.length === 1 &&
        detail.tests[0] === failure.tests[0] &&
        detail.total === failure.total &&
        detail.failures === 1 &&
        detail.errors === 0 &&
        (!failure.exception || detail.exception === failure.exception);
      const status = matches
        ? 'reproduced'
        : result.passed && tests.status === 'observed' && tests.count === failure.total
          ? 'passed'
          : 'inconclusive';
      return { location, status, ...(matches && detail.exception ? { exception: detail.exception } : {}) };
    } finally {
      await rm(output, { recursive: true, force: true });
    }
  };
  const temporary = await replay('temporary', dir);
  if (temporary.status !== 'reproduced')
    throw fail('The recorded failure did not reproduce in the isolated test. No edit was started.', 409);
  const alternate = await replay('alternate', await realpath(alternateRoot));
  const comparison = { temporary, alternate, outputSensitive: alternate.status === 'passed' };
  return { ...failure, ...(temporary.exception ? { exception: temporary.exception } : {}), comparison };
}
