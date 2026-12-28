import { dirname } from 'node:path';
import { guestRoot } from '../lib/guest.mjs';
import { initializeSite, openSite, restoreSite } from '../lib/hosted-app.mjs';
import { syncSite } from '../lib/hosted-sync.mjs';
import { serveSite } from '../lib/hosted-server.mjs';
import { recoverSite } from '../lib/hosted-recovery.mjs';

/** @param {string[]} argv */
async function run([action, dir, ...args]) {
  const commands = new Map([
    ['init', [1, 2]],
    ['serve', [0, 1]],
    ['deploy', [1]],
    ['sync', [1]],
    ['recover', [1]],
    ['rollback', [0]],
    ['login', [0]],
    ['status', [0]],
    ['backup', [1]],
    ['backfill', [0, 1]],
    ['postgres', [1]],
    ['restore', [1]],
    ['members', [0]],
    ['invite', [2]],
    ['revoke', [1]]
  ]);
  if (!dir || !commands.get(action)?.includes(args.length) || args.some(arg => !arg))
    throw Error('Use hosted-app.mjs ACTION SITE_DIR [arguments]. See docs/SELF_HOSTED_APPS.md.');
  if (action === 'init') return initializeSite(dir, args[0], args[1] === undefined ? 10000 : Number(args[1]));
  if (action === 'restore') return restoreSite(dir, args[0]);
  const site = openSite(dir);
  try {
    switch (action) {
      case 'serve': {
        const server = await serveSite(site, Number(args[0] ?? 4320));
        const address = server.address();
        if (address && typeof address === 'object')
          console.log('Serving on 127.0.0.1:' + address.port + ' for ' + site.origin);
        await new Promise(resolve => {
          const stop = () => server.close();
          process.once('SIGINT', stop);
          process.once('SIGTERM', stop);
          server.once('close', () => resolve(undefined));
        });
        return;
      }
      case 'sync':
        if (dirname(site.dir) !== guestRoot + '-sites')
          throw Error('Use a site under /var/lib/peyton-sites for automatic publication.');
        return await syncSite(site, args[0]);
      case 'deploy':
        return await site.activate(args[0]);
      case 'rollback':
        return await site.activate();
      case 'recover':
        return await recoverSite(site, Number(args[0]));
      case 'backfill':
        return await site.backfill(args.length ? Number(args[0]) : 64);
      case 'backup':
        return await site.backup(args[0]);
      case 'postgres':
        return await site.migrate(args[0]);
      case 'status':
        return { ...(await site.status()), recovery: site.protection() };
      case 'members':
        return await site.admin('members');
      case 'revoke':
        return await site.admin('members', { action: 'revoke', id: args[0] });
      case 'invite':
      case 'login': {
        if (!process.stdout.isTTY) throw Error('Sign-in links require a private terminal.');
        site.current();
        const { code } =
          action === 'login'
            ? await site.admin('session', {})
            : await site.admin('members', { action: 'invite', role: args[0], name: args[1] });
        return site.origin + '/_peyton#' + code;
      }
    }
  } finally {
    await site.close();
  }
}

process.umask(0o077);
try {
  const result = await run(process.argv.slice(2));
  if (result !== undefined) console.log(typeof result === 'string' ? result : JSON.stringify(result));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
