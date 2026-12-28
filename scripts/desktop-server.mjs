import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { createApp } from '../server.mjs';

// The bundle never contains workspace records or credentials. Always use an
// explicitly selected external data directory, sharing the existing store lock.
export async function startDesktopServer({ dataDir, port = 4310, environmentFile, ...options }) {
  if (!dataDir || !dataDir.startsWith('/')) throw Error('An absolute workspace data directory is required.');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid local server port.');
  if (environmentFile && existsSync(environmentFile)) process.loadEnvFile(environmentFile);
  if (options.databaseIdentity !== undefined) {
    const path = resolve(dataDir, 'peyton.sqlite');
    const file = lstatSync(path, { bigint: true });
    if (
      !file.isFile() ||
      realpathSync(path) !== path ||
      options.databaseIdentity !== String(file.dev) + ':' + String(file.ino)
    )
      throw Error('The desktop workspace database changed.');
  }
  const app = createApp({ ...options, dataDir: resolve(dataDir) });
  try {
    await new Promise((accept, reject) => {
      app.server.once('error', reject);
      app.server.listen(port, '127.0.0.1', () => accept(undefined));
    });
  } catch (error) {
    await app.close();
    throw error;
  }
  return app;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const value = name => {
    const i = args.indexOf(name);
    return i < 0 ? undefined : args[i + 1];
  };
  try {
    const isolated = args.includes('--isolated-work');
    if (isolated) {
      if (!process.getuid?.()) throw Error('Use a dedicated non-root Work account.');
      process.umask(0o077);
    }
    const app = await startDesktopServer({
      ...(isolated ? { workRoot: dirname(value('--data-dir')) } : {}),
      dataDir: value('--data-dir'),
      databaseIdentity: value('--database-identity'),
      port: Number(value('--port') ?? 4310),
      environmentFile: isolated ? undefined : value('--environment-file')
    });
    console.log('Peyton desktop service ready.');
    let stopping = false;
    for (const signal of ['SIGINT', 'SIGTERM'])
      process.on(signal, async () => {
        if (!stopping) {
          stopping = true;
          await app.close();
        }
      });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
