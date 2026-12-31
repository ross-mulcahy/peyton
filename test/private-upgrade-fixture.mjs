import assert from 'node:assert/strict';
import { join } from 'node:path';
import { verifyPrivateUpgrade } from '../lib/server/private-upgrade.mjs';
import { initializeSite, openSite } from '../lib/hosted-app.mjs';
import { temporaryWorkspace } from './temporary-workspace.mjs';

export const label = 'synthetic stored text';
const origin = 'https://private-test.invalid';
export const reader =
  "const result=await (await fetch('/api/state')).json();document.body.textContent=result.data.label;";
const assets = script =>
  new Map([
    [
      '/index.html',
      {
        body: Buffer.from('<!doctype html><body>Opening…<script src="/app.js" type="module"></script></body>'),
        contentType: 'text/html'
      }
    ],
    ['/app.js', { body: Buffer.from(script), contentType: 'text/javascript' }]
  ]);
export async function fixture(t, original = reader) {
  const { dir, cleanup } = await temporaryWorkspace(t, 'peyton-private-upgrade-');
  const folder = join(dir, 'site');
  initializeSite(folder, origin);
  const site = openSite(folder);
  cleanup.defer(() => site.close());
  const latest = { id: 'new', journey: 'abc', tree: 'next' };
  const active = await site.publish(
    assets(original),
    site.pointer(),
    { ...latest, id: 'original', tree: 'initial' },
    async () => {}
  );
  assert.equal(typeof active, 'string');
  site.recordHealth(site.pointer(), site.protection(), { active, proved: active, status: 'healthy', confirmations: 2 });
  const { code } = await site.admin('session', {});
  const headers = { origin, 'content-type': 'application/json' };
  const login = await site
    .current()
    .handle(new Request(origin + '/api/unlock', { method: 'POST', headers, body: JSON.stringify({ code }) }));
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const write = async (path = 'state', revision = 0, data = { label }, { method = 'PUT', status = 200 } = {}) => {
    const response = await site.current().handle(
      new Request(origin + '/api/' + path, {
        method,
        headers: { ...headers, cookie },
        body: JSON.stringify(method === 'DELETE' ? { revision } : { revision, data })
      })
    );
    assert.equal(response.status, status);
  };
  const publish = (script, inspect = undefined, check = async () => {}, options = undefined) =>
    site.publish(assets(script), site.pointer(), latest, check, input =>
      verifyPrivateUpgrade(input, new AbortController().signal, inspect, options)
    );
  return { site, active, write, publish };
}
