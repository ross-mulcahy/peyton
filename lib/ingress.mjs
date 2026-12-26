import { Resolver } from 'node:dns/promises';
import { request } from 'node:https';
import { isIPv4 } from 'node:net';

// Only the operator's plan can supply DNS names, never a project, prompt
// or uploaded file. The proxy never targets the coordinator or admin API.
export function ingressPlan(input) {
  const { zoneId, suffix, address, slots, postgres = false, capacity = 10000 } = input;
  if (
    Object.keys(input).some(k => !['zoneId', 'suffix', 'address', 'slots', 'postgres', 'capacity'].includes(k)) ||
    typeof zoneId !== 'string' ||
    !/^[a-f0-9]{32}$/.test(zoneId) ||
    typeof suffix !== 'string' ||
    suffix.length > 230 ||
    !/^[a-z]{2,63}$/.test(suffix.split('.').at(-1)) ||
    !suffix.includes('.') ||
    !suffix.split('.').every(s => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s)) ||
    !isIPv4(address) ||
    !publicAddress(address) ||
    !Number.isSafeInteger(slots) ||
    slots < 1 ||
    slots > 8 ||
    typeof postgres !== 'boolean' ||
    !Number.isSafeInteger(capacity) ||
    capacity < 1024 ||
    capacity > 100000
  )
    throw Error('Expected a Cloudflare zone ID, DNS suffix, public IPv4 address and 1–8 slots.');
  const sites = Array.from({ length: slots }, (_, i) => ({
    name: 'peyton-ingress-' + (i + 1),
    host: 'app-' + (i + 1) + '.' + suffix,
    port: 4450 + i,
    database: postgres ? 'peyton_edge_' + (i + 1) : ''
  }));
  return { zoneId, address, capacity, sites };
}

function publicAddress(address) {
  const [a, b, c] = address.split('.').map(Number);
  return (
    a > 0 &&
    a < 224 &&
    ![10, 127].includes(a) &&
    !(a === 100 && b >= 64 && b <= 127) &&
    !(a === 169 && b === 254) &&
    !(a === 172 && b >= 16 && b <= 31) &&
    !(a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) &&
    !(a === 198 && ([18, 19].includes(b) || (b === 51 && c === 100))) &&
    !(a === 203 && b === 0 && c === 113)
  );
}

export function proxyConfig(plan) {
  return (
    '{\n  admin off\n}\n' +
    plan.sites.map(({ host, port }) => host + ' {\n  reverse_proxy 127.0.0.1:' + port + '\n}\n').join('')
  );
}

// No update or delete capability in this client. An existing address is
// reusable only with this installation's marker and a matching target.
export function cloudflare(plan, token, owner, send = fetch) {
  if (!/^[\x21-\x7e]{16,512}$/.test(token) || !/^[a-f0-9]{32}$/.test(owner)) throw Error('Invalid DNS credentials.');
  const endpoint = 'https://api.cloudflare.com/client/v4/zones/' + plan.zoneId + '/dns_records';
  const comment = 'Peyton ' + owner;
  async function api(query, body = undefined) {
    const response = await send(endpoint + query, {
      method: body ? 'POST' : 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined
    });
    if (!response.ok) throw Error('Cloudflare DNS request failed.');
    const data = await response.json();
    if (data?.success !== true) throw Error('Cloudflare DNS request failed.');
    return data;
  }
  async function check(host) {
    const { result, result_info: info } = await api('?name=' + encodeURIComponent(host) + '&per_page=5');
    if (!Array.isArray(result) || info?.total_count !== result.length || result.length > 1)
      throw Error('Ambiguous DNS response.');
    if (!result.length) return false;
    const record = result[0];
    if (
      record?.comment !== comment ||
      record.name !== host ||
      record.type !== 'A' ||
      record.content !== plan.address ||
      record.proxied !== false
    )
      throw Error('DNS record collision.');
    return true;
  }
  return {
    async preflight() {
      for (const { host } of plan.sites) await check(host);
    },
    async ensure(host) {
      if (!plan.sites.some(site => site.host === host)) throw Error('Unmanaged DNS name.');
      if (await check(host)) return;
      await api('', { name: host, type: 'A', content: plan.address, proxied: false, ttl: 300, comment });
      if (!(await check(host))) throw Error('DNS creation not confirmed.');
    }
  };
}

async function addresses(host) {
  const resolver = new Resolver({ timeout: 3000, tries: 2 });
  const [v4, v6] = await Promise.all([
    resolver.resolve4(host),
    resolver.resolve6(host).catch(error => {
      if (error.code === 'ENODATA') return [];
      throw error;
    })
  ]);
  return [...v4, ...v6];
}

// Connect only to the configured endpoint. Require the exact SNI name and
// trusted certificate, without redirects or any user/administrative headers.
export function ingressGet(host, address, path) {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: address,
        servername: host,
        headers: { Host: host },
        path,
        rejectUnauthorized: true,
        agent: false,
        signal: AbortSignal.timeout(8000)
      },
      res => {
        res.on('error', reject);
        let body = '';
        res.setEncoding('utf8');
        res.on('data', chunk => {
          body += chunk;
          if (body.length > 4096) res.destroy(Error('Oversized ingress response.'));
        });
        res.on('end', () => resolve({ code: res.statusCode, body }));
      }
    );
    req.on('error', reject);
    req.end();
  });
}

export async function publishedRelease(host, address, lookup = addresses, get = ingressGet) {
  const ips = await lookup(host);
  if (ips.length !== 1 || ips[0] !== address) throw Error('DNS has not converged.');
  const health = await get(host, address, '/api/health');
  if (health.code === 503) return null;
  if (health.code !== 200) throw Error('Expected HTTPS health response.');
  const release = JSON.parse(health.body)?.release;
  if (
    typeof release !== 'string' ||
    !/^[a-f0-9]{64}$/.test(release) ||
    (await get(host, address, '/api/state')).code !== 401
  )
    throw Error('Release or access check failed.');
  return release;
}
