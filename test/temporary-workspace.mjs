import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Node runs t.after hooks in registration order and stops at the first rejection.
// Use one hook with reverse disposal so a server flushes diagnostics and releases
// its listener before the workspace is removed, even if another disposer fails.
export async function temporaryWorkspace(t, prefix) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  const cleanup = new globalThis.AsyncDisposableStack();
  cleanup.defer(() => rm(dir, { recursive: true, force: true }));
  t.after(() => cleanup.disposeAsync());
  return { dir, cleanup };
}
