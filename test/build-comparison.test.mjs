import test from 'node:test';
import assert from 'node:assert/strict';
import {
  reportedPair,
  pairResponses,
  nextPairNumber,
  checkPair,
  prepareComparison,
  comparisonView
} from '../lib/build-comparison.mjs';
import { needsBuildPair } from '../public/blocker-guidance.js';
test('AU-53 comparison starts after verified numbers in this project and earlier pairs', () => {
  const runs = ['p', 'other'].map((projectId, i) => ({
    projectId,
    type: 'verification',
    report: { checks: [{ kind: 'native-smoke', passed: true, nativeBuild: String(i ? 300 : 22) }] }
  }));
  assert.equal(nextPairNumber(runs, [], 'p', '19'), 23);
  assert.equal(
    nextPairNumber(runs, [{ id: 'comparison:x', projectId: 'p', builds: [{ build: '24' }] }], 'p', '19'),
    25
  );
  assert.equal(nextPairNumber(runs, [], 'p', '32'), 33);
  assert.throws(() => nextPairNumber([], [], 'p', 'x'), /numeric/);
});
test('AU-53 no duplicate, skipped or unrelated app can masquerade as a signed pair', () => {
  const a = { build: '8', version: '1', cdhash: 'first', sha256: 'one', identifier: 'demo' };
  const b = { ...a, build: '9', cdhash: 'second', sha256: 'two' };
  checkPair([a, b], 8);
  for (const change of [
    { cdhash: a.cdhash },
    { sha256: a.sha256 },
    { identifier: 'other' },
    { build: '10' },
    { version: '2' }
  ])
    assert.throws(() => checkPair([a, { ...b, ...change }], 8), /distinct/);
});
test('AU-53 text cannot authorise signing and stale saved pairs are not offered', async () => {
  const ticket = {
    id: 'a',
    status: 'ready',
    acceptance: 'In live use, open both signed builds.',
    executionBlocker: { owner: 'peyton' }
  };
  assert.ok(needsBuildPair(ticket.acceptance));
  assert.equal(needsBuildPair('Check two signed builds in the simulator.'), false);
  const project = { id: 'p' };
  const app = { queue: { preferences: () => ({}) }, store: { get: () => ({}) } };
  await assert.rejects(prepareComparison(app, project, ticket), /approved signing/);
  assert.equal(comparisonView([{ id: 'comparison:a', binding: 'wrong' }], project, ticket), undefined);
});
test('AU-54 observations require this pair and two real responses, including failure reports', () => {
  const builds = [{ label: '1.0 · Build 41' }, { label: '1.0 · Build 42' }];
  const record = { pairId: 'pair', projectId: 'p', ticketId: 't', revision: 2, at: '2026-02-01T10:00:00Z', builds };
  const note = { id: 'n', text: '1.0 · Build 41 — ok\n1.0 · Build 42 — failed', createdAt: '2026-02-01T10:01:00Z' };
  const ticket = {
    id: 't',
    projectId: 'p',
    revision: 2,
    notes: [note],
    changeLog: [{ kind: 'decision', noteId: note.id }]
  };
  assert.deepEqual(reportedPair(record, ticket).results, ['ok', 'failed']);
  for (const patch of [
    { id: 'other' },
    { revision: 3 },
    { projectId: 'other' },
    { changeLog: [] },
    { notes: [note, { supersedes: 'n' }] }
  ])
    assert.equal(reportedPair(record, { ...ticket, ...patch }), undefined);
  for (const patch of [
    { source: 'review' },
    { comparisonId: 'other' },
    { createdAt: '2026-02-01T09:00:00Z' },
    { text: note.text.replace('42', '421') },
    { text: note.text.replace('failed', '') },
    { text: note.text.split('\n')[0] }
  ])
    assert.equal(reportedPair(record, { ...ticket, notes: [{ ...note, ...patch }] }), undefined);
  assert.equal(pairResponses(builds, '1.0 · Build 41 — \n1.0 · Build 42 — '), null);
  assert.deepEqual(
    reportedPair(record, {
      ...ticket,
      notes: [note, { ...note, id: 'new', comparisonId: 'pair', text: note.text.replace('failed', 'still failed') }]
    }).results,
    ['ok', 'still failed']
  );
});
