import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { clusterRead, collectObservations, serviceRead } from '../../lib/observations.mjs';

try {
  const credential = name => readFileSync(join(process.env.CREDENTIALS_DIRECTORY, name), 'utf8').trim();
  const config = JSON.parse(credential('config.json'));
  const sample = await collectObservations(
    config,
    origin => clusterRead(origin, credential('ca.pem'), credential('token')),
    serviceRead
  );
  const target = join(process.env.RUNTIME_DIRECTORY, 'latest.json');
  writeFileSync(target + '.tmp', JSON.stringify(sample), { mode: 0o640 });
  renameSync(target + '.tmp', target);
} catch {
  console.error('Observation failed. Check the service credentials, configuration and runtime directory.');
  process.exitCode = 1;
}
