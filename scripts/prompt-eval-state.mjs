import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
export async function evaluationFingerprint(root) {
  const hash = createHash('sha256');
  const walk = async directory => {
    for (const entry of (await readdir(join(root, directory), { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name)
    )) {
      const path = `${directory}/${entry.name}`;
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) {
        hash.update(path + '\0');
        hash.update(await readFile(join(root, path)));
      }
    }
  };
  await walk('evals');
  return hash.digest('hex');
}
export async function requirePassingEvaluations(root, release) {
  let report;
  try {
    report = JSON.parse(await readFile(join(root, '.cache/evals/offline-results.json'), 'utf8'));
  } catch {
    throw Error('Run npm run eval:offline before packaging. No current offline evaluation report exists.');
  }
  if (
    report.mode !== 'offline-contract-replay' ||
    report.modelCalls !== 0 ||
    report.costUsd !== 0 ||
    report.stats?.failures !== 0 ||
    report.stats?.errors !== 0 ||
    !(report.stats?.successes > 0) ||
    report.release?.sourceSha256 !== release.sourceSha256 ||
    report.evaluationSha256 !== (await evaluationFingerprint(root))
  )
    throw Error(
      'Offline prompt evaluations are failed or stale. Run npm run eval:offline after the final source or fixture change before packaging.'
    );
  return { successes: report.stats.successes, evaluationSha256: report.evaluationSha256 };
}
