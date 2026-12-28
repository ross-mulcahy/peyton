import { mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { initializeWorkRoot } from '../lib/server/work-profile.mjs';
import { createApp } from '../server.mjs';

// Run under a dedicated non-root OS user. No configurable data path, network
// binding or provider environment is shared with the desktop launcher.
async function launch() {
  if (!process.getuid?.()) throw Error('Run the Work instance under its own non-root user.');
  process.umask(0o077);
  const workRoot = join(realpathSync(homedir()), '.peyton-work-instance');
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--init') {
    mkdirSync(workRoot, { mode: 0o700 });
    initializeWorkRoot(workRoot);
    console.log('Work instance initialized. Put projects in ' + join(workRoot, 'projects'));
    return;
  }
  if (args.length) throw Error('Use --init once to initialize, then start with no arguments.');
  const app = createApp({ workRoot });
  let stopping = false;
  async function stop() {
    if (stopping) return;
    stopping = true;
    await app.close();
  }
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, stop);
  app.server.once('error', async () => {
    console.error('Unable to bind Peyton Work to 127.0.0.1:4311.');
    await stop();
    process.exitCode = 1;
  });
  app.server.listen(4311, '127.0.0.1', () => {
    console.log('Open http://127.0.0.1:4311/ as work. The password changes at each start.');
    console.log('Read the password from ' + join(workRoot, 'access-token'));
  });
}

launch().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
