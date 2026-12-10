import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server.mjs';
import { runMinutes, runTimeLimit, defaultRunMinutes } from '../lib/run-limits.mjs';

test('run time limits default to 15 minutes and accept 5 to 240 whole minutes', () => {
  assert.equal(defaultRunMinutes, 15);
  assert.deepEqual(runTimeLimit(undefined), {
    minutes: 15,
    ms: 15 * 60 * 1000,
    message: 'Time limit reached (15 minutes).'
  });
  assert.equal(runTimeLimit({ runTimeLimitMinutes: 45 }).ms, 45 * 60 * 1000);
  assert.equal(runTimeLimit({ runTimeLimitMinutes: 45 }).message, 'Time limit reached (45 minutes).');
  // A bad stored value falls back instead of disabling the limit.
  assert.equal(runTimeLimit({ runTimeLimitMinutes: 0 }).minutes, 15);
  assert.equal(runTimeLimit({ runTimeLimitMinutes: 'x' }).minutes, 15);
  assert.equal(runMinutes(''), null);
  assert.equal(runMinutes(null), null);
  assert.equal(runMinutes('30'), 30);
  for (const bad of [4, 241, 12.5, 'soon', true]) assert.throws(() => runMinutes(bad), /5 to 240/);
});

test('a project saves, clears and rejects its run time limit', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'peyton-run-limits-'));
  const app = createApp({ dataDir: dir, connectionOptions: { env: {} } });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${app.server.address().port}`,
    token = (await (await fetch(url + '/api/state')).json()).csrf;
  const request = async (path, body, method = 'POST') => {
    const response = await fetch(url + path, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Peyton-Token': token },
      body: JSON.stringify(body)
    });
    return { status: response.status, data: await response.json() };
  };
  const created = await request('/api/projects', {
    name: 'Slow tests',
    workspace: 'personal',
    runTimeLimitMinutes: '30'
  });
  assert.equal(created.data.runTimeLimitMinutes, 30);
  const kept = await request(`/api/projects/${created.data.id}`, { name: 'Slow tests' }, 'PATCH');
  assert.equal(kept.data.runTimeLimitMinutes, 30);
  const rejected = await request(
    `/api/projects/${created.data.id}`,
    { name: 'Slow tests', runTimeLimitMinutes: 1000 },
    'PATCH'
  );
  assert.equal(rejected.status, 400);
  const cleared = await request(
    `/api/projects/${created.data.id}`,
    { name: 'Slow tests', runTimeLimitMinutes: '' },
    'PATCH'
  );
  assert.equal(cleared.data.runTimeLimitMinutes, null);
});
