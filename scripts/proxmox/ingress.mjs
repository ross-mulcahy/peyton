import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { ingressPlan, cloudflare, proxyConfig, publishedRelease } from '../../lib/ingress.mjs';

const read = path => readFileSync(path, 'utf8').trim();
const root = '/etc/peyton-ingress';

function keep(name, data, mode = 0o600) {
  const path = join(root, name);
  try {
    writeFileSync(path, data, { flag: 'wx', mode });
  } catch (error) {
    if (error.code !== 'EEXIST' || read(path) !== data.trim()) throw Error('Refusing to replace ' + name + '.');
  }
}

async function setup() {
  const config = read(join(root, 'config.json'));
  const plan = ingressPlan(JSON.parse(config));
  const ownerFile = join(root, 'owner');
  try {
    writeFileSync(ownerFile, randomBytes(16).toString('hex'), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  await cloudflare(plan, read(join(root, 'token')), read(ownerFile)).preflight();
  keep('installed.json', config + '\n');
  keep('Caddyfile', proxyConfig(plan), 0o644);
  for (const { name, host, port, database } of plan.sites)
    console.log(name, 'https://' + host, port, plan.capacity, database);
}

async function monitor() {
  const credential = name => read(join(process.env.CREDENTIALS_DIRECTORY, name));
  const plan = ingressPlan(JSON.parse(credential('installed.json')));
  const dns = cloudflare(plan, credential('token'), credential('owner'));
  const releases = {};
  await Promise.all(
    plan.sites.map(async ({ host }) => {
      let stage = 'Cloudflare record or collision';
      try {
        await dns.ensure(host);
        stage = 'DNS propagation, certificate or HTTPS response';
        const release = await publishedRelease(host, plan.address);
        if (release) releases['https://' + host] = release;
        console.log(host, release ? 'checked' : 'waiting for deployment');
      } catch {
        console.error(host, stage + ' check failed. Retrying on the next timer.');
        process.exitCode = 1;
      }
    })
  );
  const file = '/run/peyton-ingress/ready.json';
  writeFileSync(file + '.new', JSON.stringify({ checked: Date.now(), releases }), { mode: 0o644 });
  renameSync(file + '.new', file);
}

try {
  if (process.argv[2] === 'setup') await setup();
  else if (process.argv[2] === 'monitor') await monitor();
  else throw Error('Invalid command.');
} catch (error) {
  // Never emit provider responses, credential text or raw input excerpts.
  const reason = [
    'Ambiguous DNS response.',
    'DNS record collision.',
    'Invalid DNS credentials.',
    'Cloudflare DNS request failed.'
  ].includes(error.message)
    ? error.message
    : 'Check configuration, file permissions, connectivity and existing pool identity.';
  console.error('Ingress setup or reconciliation failed.', reason);
  process.exitCode = 1;
}
