import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { temporaryWorkspace } from './temporary-workspace.mjs';
import { matchingClips, recordingBytes, recordingBuilds, recordingScope } from '../lib/desktop-recordings.mjs';
import { evidencePanel } from '../public/evidence-panel.js';

test('AU-27 cross-build evidence needs both distinct recordings at the same revision and source', () => {
  const t = {
    id: 'a',
    title: 'Example',
    projectId: 'p',
    revision: 2,
    executionBlocker: {
      runId: 'r',
      reason: 'Record the screen',
      nextAction: 'Compare builds 17 and 18, then click on build 18.'
    }
  };
  const row = build => {
    const clip = {
      id: randomUUID(),
      ticketId: 'a',
      projectId: 'p',
      revision: 2,
      blockerId: 'r',
      identifier: 'demo',
      build,
      bundleSha256: 'digest' + build,
      sha256: 'media' + build,
      fingerprint: 'source',
      bundle: '<app>',
      seconds: 10
    };
    return { ...clip, id: 'recording:' + clip.id, clip };
  };
  const a = row('17'),
    b = row('18');
  assert.deepEqual(recordingBuilds(t.executionBlocker), ['17', '18']);
  assert.deepEqual(matchingClips(t, [a]), []);
  assert.deepEqual(
    matchingClips(t, [a, b]).map(c => c.build),
    ['17', '18']
  );
  assert.deepEqual(matchingClips({ ...t, revision: 3 }, [a, b]), []);
  for (const field of ['sha256', 'bundleSha256', 'fingerprint', 'identifier']) {
    const clip = { ...b.clip, [field]: ['sha256', 'bundleSha256'].includes(field) ? a.clip[field] : 'different' };
    assert.deepEqual(matchingClips(t, [a, { ...b, clip }]), []);
  }
  assert.equal(recordingScope(t, { id: 'p', isolation: 'shared' }), false);
  const html = String(evidencePanel({ tickets: [t], recordings: [a.clip, b.clip] }, { id: 'p' }, () => ''));
  assert.match(html, /Build 17/);
  assert.match(html, /Build 18/);
  assert.doesNotMatch(html, /<app>/);
});
test('AU-27 recording playback verifies the bounded local file on every read', async t => {
  const { dir } = await temporaryWorkspace(t, 'peyton-recordings-');
  const data = Buffer.from('0000ftypTEST');
  const clip = { id: randomUUID(), bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') };
  await mkdir(join(dir, 'recordings'));
  const file = join(dir, 'recordings', clip.id + '.mp4');
  await writeFile(file, data);
  assert.deepEqual(await recordingBytes(dir, clip), data);
  await writeFile(file, Buffer.from('0000ftypEDIT'));
  await assert.rejects(recordingBytes(dir, clip), /changed/);
  await assert.rejects(recordingBytes(dir, { ...clip, id: '../escape' }), /changed/);
});

test('AU-27 automated recording requires ordered observations and retained frame digests from the exact build', async t => {
  const { observedSteps } = await import('../lib/desktop-recordings.mjs');
  const { png } = await import('./fixture-png.mjs');
  const { dir } = await temporaryWorkspace(t, 'peyton-trace-');
  const step = { action: 'control-menu', target: 'example', expect: 'active' };
  const frame = png();
  const report = {
    format: 'peyton-native-smoke',
    passed: true,
    build: '17',
    desktop: {
      format: 'peyton-desktop-v1',
      build: '17',
      offline: true,
      steps: [{ ...step, dispatched: true, observed: 'active', file: 'desktop-1.png' }]
    }
  };
  await writeFile(join(dir, 'report.json'), JSON.stringify(report));
  await writeFile(join(dir, 'desktop-1.png'), frame);
  assert.equal((await observedSteps([step], '17', dir))[0].sha256, createHash('sha256').update(frame).digest('hex'));
  await assert.rejects(observedSteps([step], '18', dir));
  await assert.rejects(observedSteps([{ ...step, expect: 'missing' }], '17', dir));
});
