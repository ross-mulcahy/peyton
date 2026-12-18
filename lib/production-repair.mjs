import { mkdtemp, realpath, rm, writeFile, rename, chmod } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { collectSource, repository } from './source-repository.mjs';
import { materialize } from './source-control.mjs';
import { isTestFile } from './test-integrity.mjs';
import { editable } from './repair-focus.mjs';
import { fail } from './store.mjs';

// Keep the worker away from the ticket tree. Only promote an existing,
// observed production file. Never copy a path or a symlink from a worker.
export async function productionRepair(dataDir, run, snapshot, directory, guard, work) {
  const proof = run.diagnosis;
  const blocked = () =>
    fail(
      'The repair must change one traced implementation file and preserve the frozen tests. The draft was kept.',
      409
    );
  if (
    !proof?.reproduced ||
    proof.strategy !== 'production' ||
    proof.sha !== run.unit.sha ||
    !proof.affected?.length ||
    run.context.project.path !== directory ||
    !run.context.project.localWorkers ||
    !run.allowEdits
  )
    throw blocked();
  const root = await realpath(await mkdtemp(join(tmpdir(), 'peyton-production-')));
  try {
    await materialize(await repository(dataDir, run.projectId), proof.sha, root);
    if ((await collectSource(root, dataDir)).hash !== snapshot.hash) throw blocked();
    guard();
    const result = await work(root);
    guard();
    if (result?.outcome !== 'completed') throw blocked();
    const draft = await collectSource(root, dataDir);
    if (draft.files.size !== snapshot.files.size) throw blocked();
    const changes = [];
    for (const [path, file] of snapshot.files) {
      const other = draft.files.get(path);
      if (!other || other.mode !== file.mode) throw blocked();
      if (other.hash === file.hash) continue;
      if (
        isTestFile(path) ||
        !editable(path) ||
        !proof.locations.some(([source]) => source === path) ||
        !run.context.project.testProfile.sources.includes(path)
      )
        throw blocked();
      changes.push({ path, other });
    }
    if (changes.length !== 1) throw blocked();
    const [{ path, other }] = changes;
    const dest = join(directory, path);
    if ((await realpath(dest)) !== dest) throw blocked();
    const stage = join(dirname(dest), '.peyton-' + randomUUID() + '.tmp');
    try {
      await writeFile(stage, other.bytes, { mode: 0o600, flag: 'wx' });
      await chmod(stage, other.mode);
      if ((await collectSource(directory, dataDir)).hash !== snapshot.hash) throw blocked();
      guard();
      await rename(stage, dest);
    } finally {
      await rm(stage, { force: true });
    }
    return result;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
