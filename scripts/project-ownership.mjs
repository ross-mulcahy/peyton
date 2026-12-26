import { join, resolve } from 'node:path';
import { transferGoal } from '../lib/goal-transfer.mjs';
const [action, workspace, ...args] = process.argv.slice(2);
try {
  if (!workspace) throw Error('Use project-ownership.mjs ACTION WORKSPACE [arguments]. See docs/SELF_HOSTED_APPS.md.');
  const root = resolve(workspace);
  const result = await transferGoal(
    { dataDir: join(root, 'data'), goalRoot: process.env.PEYTON_BUILDS ?? join(root, 'builds') },
    action,
    args
  );
  console.log(JSON.stringify(result));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
