import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { goalSnapshot } from './preview.mjs';
import { goalHeaders } from './goal-deployment.mjs';
import { isSensitivePath } from './sensitive-paths.mjs';
import { executable, scanSource } from './source-repository.mjs';
import { fail, now } from './store.mjs';

export function cloudTarget(input, workspace, prior) {
  if (
    input.product === 'persistent' &&
    prior?.project?.goalPersistent &&
    workspace === 'personal' &&
    prior.project.workspace === workspace
  ) {
    if (input.cloudTeam && input.cloudTeam !== prior.project.cloudTeam)
      throw fail('Updates must use the original team.');
    return cloudTarget({ product: 'persistent', cloudTeam: prior.project.cloudTeam }, workspace, null);
  }
  if (!['cloud', 'persistent'].includes(input.product)) return null;
  if (
    workspace !== 'personal' ||
    prior ||
    typeof input.cloudTeam !== 'string' ||
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(input.cloudTeam)
  )
    throw fail('A public demo requires a new Personal project and a Spacefast team slug.');
  return input.cloudTeam;
}

// Keep untrusted assets out of the build system entirely. They enter the fixed
// worker as base64 literals, never as configuration, modules or install hooks.
export async function cloudAssets(files, root, maxBytes = 512 * 1024) {
  const sources = join(root, 'scan');
  await mkdir(sources);
  const assets = [];
  let total = 0;
  for (const [name, { body, contentType }] of files) {
    total += body.length;
    if (
      total > maxBytes ||
      !/^\/(?:[A-Za-z0-9_-][\w.-]*\/)*[A-Za-z0-9_-][\w.-]*\.(?:html|css|m?js|png|jpe?g|webp|json|svg|woff2)$/.test(
        name
      ) ||
      isSensitivePath(name) ||
      /(?:^|\/)(?:node_modules|credentials|secrets?|tokens?|package(?:-lock)?|.*\.test)(?:\.|\/)/i.test(name)
    )
      throw fail('Unsupported public demo asset.');
    await writeFile(join(sources, String(assets.length) + name.slice(name.lastIndexOf('.'))), body);
    assets.push([name, [contentType, body.toString('base64')]]);
  }
  await scanSource(root, sources);
  return assets;
}

export async function cloudBundle(files, hash, root, ownerDigest = null) {
  const assets = await cloudAssets(files, root);
  if (!/^[a-f0-9]{64}$/.test(hash)) throw fail('Missing release fingerprint.');
  const folder = join(root, 'peyton-' + hash.slice(0, 12));
  await mkdir(folder);
  // Only Peyton's own modules enter the executable bundle. Keep each module's
  // private helpers scoped, even if they use the same local names.
  const workerModule = name => readFile(new URL('./goal-cloud-' + name + '.mjs', import.meta.url), 'utf8');
  const service = async (name, factory) => {
    const source = await workerModule(name);
    return 'const ' + factory + ' = (() => {\n' + source.replace(/^export /gm, '') + '\nreturn ' + factory + ';})();\n';
  };
  const api =
    (await service('records', 'createRecordStore')) +
    (await service('members', 'createMembers')) +
    (await workerModule('api')).replace(/^import .*$/gm, '');
  if (ownerDigest !== null && !/^[0-9a-f]{64}$/.test(ownerDigest)) throw fail('Invalid owner digest.');
  const handler =
    api +
    `
const assets = new Map(${JSON.stringify(assets)});
const owner = ${JSON.stringify(ownerDigest)};
const login = ${JSON.stringify(loginPage)};
const headers = ${JSON.stringify(goalHeaders)};
export default { async fetch(request, env) {
  const path = new URL(request.url).pathname;
  if (path.startsWith('/api/')) {
    if (!env.DB) return new Response(null,{status:503});
    return cloudHandler(env.DB,${JSON.stringify(hash)},owner)(request);
  }
  if(owner && path==='/_peyton') return new Response(login,{headers:{...headers,'Content-Type':'text/html; charset=utf-8'}});
  const asset = assets.get(path.endsWith('/') ? path + 'index.html' : path);
  if (!asset || !['HEAD','GET'].includes(request.method)) return new Response(null,{status:404});
  return new Response(request.method==='HEAD' ? null : Uint8Array.from(atob(asset[1]), c=>c.charCodeAt(0)),{headers:{...headers,'Content-Type':asset[0]}});
}};
`;
  await writeFile(join(folder, 'handler.js'), handler);
  await writeFile(join(folder, 'sf.jsonc'), JSON.stringify({ runtime: { kind: 'functions', entry: 'handler.js' } }));
  return folder;
}

export const loginPage = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Open workspace</title>
<p id="note">Opening your workspace…</p>
<script>
(async () => {
 const code = location.hash.slice(1);
 history.replaceState(null, '', '/_peyton');
 if(code.length === 64){
   const response = await fetch('/api/unlock',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({code})});
   if(response.ok) { location.replace('/'); return; }
 }
 document.getElementById('note').textContent='Open this app again from Peyton for a fresh sign-in.';
})().catch(()=>{document.getElementById('note').textContent='Could not sign in. Open the app again from Peyton.';});
</script></html>`;

export const validUrl = url =>
  typeof url === 'string' && /^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:space\.fast|spacefast\.com)\/?$/.test(url);
// Spacefast can insert its SDK immediately after the opening head tag.
// Compare the raw bytes (including encoding errors) everywhere else.
export function matchesPublicIndex(actual, expected) {
  if (actual.equals(expected)) return true;
  const start = expected.indexOf('<head>');
  if (start < 0) return false;
  const offset = start + 6;
  if (!actual.subarray(0, offset).equals(expected.subarray(0, offset))) return false;
  const tag = actual
    .subarray(offset, offset + 192)
    .toString('latin1')
    .match(/^<script defer src="\/__spacefast\/sdk\.js\?v=[0-9a-f]{64}" data-spacefast-sdk="v1"><\/script>/);
  return !!tag && actual.subarray(offset + tag[0].length).equals(expected.subarray(offset));
}

export async function probeCloud(url, hash, index, signal, request = fetch, ownerKey = '', protocol = 1) {
  if (!validUrl(url)) throw fail('Unexpected public address.');
  const headers = { 'X-Workspace': randomBytes(32).toString('hex'), 'Content-Type': 'application/json' };
  const get = async (path, options = {}) =>
    request(new URL(path, url), {
      ...options,
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(15000)])
    });
  const read = async r => {
    if (r.status !== 200) throw fail('Public check failed.');
    return r.json();
  };
  const page = await get('/');
  if (
    page.status !== 200 ||
    !matchesPublicIndex(Buffer.from(await page.arrayBuffer()), index) ||
    (await read(await get('/api/health'))).release !== hash
  )
    throw fail('Live version mismatch.');
  if (ownerKey) {
    const headers = { 'X-Workspace': ownerKey };
    if ((await get('/api/state')).status !== 401) throw fail('Persistent storage check failed.');
    const probe = await read(await get('/api/probe', { headers }));
    // Earlier hosts return no schema. Read only their current revision for
    // compatibility when upgrading or rolling back to a pre-records build.
    const { revision } = probe.schema === undefined ? await read(await get('/api/state', { headers })) : probe;
    if (
      probe.release !== hash ||
      probe.ok !== true ||
      !Number.isSafeInteger(revision) ||
      revision < 0 ||
      (probe.schema !== undefined && probe.schema !== 1)
    )
      throw fail('Persistent storage check failed.');
    if (protocol === 2) {
      if (probe.schema !== 1 || (await get('/api/records')).status !== 401) throw fail('Records are not private.');
      const { schema, used, capacity } = await read(await get('/api/records', { headers }));
      if (schema !== 1 || capacity !== 1024 || !Number.isInteger(used) || used < 0 || used > capacity)
        throw fail('Unexpected SQL record store.');
      return { revision, records: used };
    }
    return revision;
  }
  const path = '/api/state';
  const options = { method: 'PUT', headers, body: JSON.stringify({ revision: 0, data: { probe: hash } }) };
  const result = await read(await get(path, options));
  const saved = await read(await get(path, { headers }));
  if (
    result.revision !== 1 ||
    saved.revision !== 1 ||
    saved.data?.probe !== hash ||
    (await get(path, options)).status !== 409
  )
    throw fail('Public storage check failed.');
}

export async function spacefastClient(folder, signal) {
  const bin = await executable([
    '/opt/homebrew/bin/spacefast',
    '/usr/local/bin/spacefast',
    join(homedir(), '.local/bin/spacefast')
  ]);
  if (!bin) throw fail('Missing CLI.');
  const run = async args => {
    const { stdout } = await promisify(execFile)(bin, [...args, '--non-interactive', '--json'], {
      cwd: folder,
      timeout: 240000,
      signal,
      maxBuffer: 2048000,
      env: { HOME: homedir(), PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin' }
    });
    return JSON.parse(stdout).data;
  };
  const status = await run(['status']);
  if (!status?.user?.id || status.linked || status.linkPath || status.statePath)
    throw fail('Use a signed-in account and a new site.');
  return run;
}

export async function publishVersion(run, team, current, previous = null) {
  const args = [
    'publish',
    '.',
    ...(previous ? ['--space', previous.spaceId] : ['--access', 'public', '--noindex']),
    '--team',
    team,
    '--no-open',
    '--skip-install',
    '--wait',
    '--wait-timeout',
    '180',
    '--no-stream'
  ];
  const plan = await run([...args, '--dry-run']);
  if (
    (previous ? plan?.target?.spaceRef !== previous.spaceId : plan?.target !== null || plan.access !== 'public') ||
    !plan.files?.entries?.some(f => f.path.startsWith('__spacefast/functions/bundles/')) ||
    !(await current())
  )
    throw fail('Invalid public target.');
  const receipt = await run(args);
  if (!receipt?.space?.id || !receipt.version?.id) throw fail('Missing site receipt.');
  // Some CLI versions expose activation only through the live channel.
  return receipt;
}

export async function inspectVersion(run, team, spaceId) {
  const info = await run(['spaces', 'inspect', '--space', spaceId]);
  if (
    info.space?.id !== spaceId ||
    info.space?.teamSlug !== team ||
    info.space.anonymous ||
    info.space.audience?.level !== 'Public' ||
    info.liveVersion?.status !== 'ready' ||
    info.liveVersion.id !== info.space.channels?.live?.versionId ||
    !validUrl(info.space.liveUrl)
  )
    throw fail('Unexpected activation identity.');
  return { space: info.space, version: info.liveVersion, audience: info.space.audience };
}
async function release(folder, team, signal, current) {
  const run = await spacefastClient(folder, signal);
  const receipt = await publishVersion(run, team, current);
  const live = await inspectVersion(run, team, receipt.space.id);
  if (live.version.id !== receipt.version.id) throw fail('Unexpected activation identity.');
  return live;
}

export async function publishCloud(app, project, delivery, signal, publish = release, probe = probeCloud) {
  let root;
  let reason = 'Public assets failed verification, size or secret checks.';
  /** @type {{spaceId?:string,versionId?:string,url?:string,audience?:string,hash?:string}} */
  const receipt = {};
  try {
    const { files, current } = await goalSnapshot(app, project.id, project);
    const valid = () =>
      !signal.aborted &&
      !app.closing &&
      current() &&
      app.autopilot.status(project.id)?.delivery?.hash === delivery.hash &&
      app.autopilot.status(project.id)?.cloud?.status === 'publishing' &&
      JSON.stringify(app.store.get('projects', project.id)) === JSON.stringify(project);
    if (
      project.goalCloud !== true ||
      project.previousProjectId ||
      !cloudTarget({ product: 'cloud', cloudTeam: project.cloudTeam }, project.workspace, null) ||
      !valid()
    )
      throw fail('Cloud delivery unavailable.');
    root = await mkdtemp(join(tmpdir(), 'peyton-cloud-'));
    const folder = await cloudBundle(files, delivery.hash, root);
    reason = 'Check Spacefast sign-in, team and publishing access. Publication could not be confirmed.';
    const result = await publish(folder, project.cloudTeam, signal, valid);
    const url = result.space?.liveUrl,
      versionId = result.version?.id;
    if (!versionId || !result.space?.id || !validUrl(url)) throw fail('Invalid receipt.');
    Object.assign(receipt, {
      spaceId: result.space.id,
      versionId,
      url,
      audience: result.audience?.message,
      hash: delivery.hash
    });
    reason = 'The site may be public. Activation or live storage verification failed.';
    if (result.activation?.outcome !== 'activated' && result.space?.channels?.live?.versionId !== versionId)
      throw fail('No activation.');
    for (const delay of [0, 2000, 6000, 15000]) {
      await wait(delay, undefined, { signal });
      if (!valid()) break;
      try {
        await probe(url, delivery.hash, files.get('/index.html').body, signal);
        if (valid()) return { ...receipt, status: 'live', checkedAt: now() };
      } catch {
        /* Retry only the independent readback, never site creation. */
      }
    }
  } catch {
    /* CLI diagnostics can contain credentials. Expose only the stage. */
  } finally {
    if (root) await rm(root, { recursive: true, force: true }).catch(() => {});
  }
  return { ...receipt, status: 'blocked', reason };
}
