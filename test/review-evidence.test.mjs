import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runVerification } from '../lib/verification.mjs';
import { reviewEvidence } from '../lib/review-evidence.mjs';
import { evidenceMarkup } from '../public/review-evidence.js';

test('review provenance checks the current files and profile, and never substitutes an older pass', async t => {
  const root = await mkdtemp(join(tmpdir(), 'peyton-review-evidence-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'source.txt'), 'original');
  await writeFile(join(root, 'build.txt'), 'build one');
  const project = {
    path: root,
    testProfile: {
      version: 1,
      enabled: true,
      sources: ['source.txt'],
      targets: ['build.txt'],
      commands: [{ name: 'Synthetic check', kind: 'test', argv: ['/usr/bin/true'] }]
    }
  };
  const ticket = { id: 'ticket', revision: 2, updatedAt: 'saved' };
  const checked = await runVerification({
    project,
    outputDirectory: join(root, 'artifacts'),
    signal: new AbortController().signal,
    onEvent: () => {},
    commandImpl: async () => ({ passed: true, exitCode: 0, log: 'Synthetic pass', error: '' })
  });
  const run = {
    id: 'check',
    ticketId: ticket.id,
    revision: 2,
    type: 'verification',
    status: 'succeeded',
    report: checked.report,
    context: { project: structuredClone(project) }
  };
  assert.equal((await reviewEvidence(project, ticket, [run])).status, 'current');
  assert.equal((await reviewEvidence(project, ticket, [{ ...run, status: 'running' }])).status, 'pending');
  assert.equal((await reviewEvidence(project, ticket, [{ ...run, report: null }])).status, 'unknown');
  assert.equal((await reviewEvidence(project, { ...ticket, revision: 3 }, [run])).status, 'none');
  assert.equal(
    (await reviewEvidence(project, ticket, [run, { ...run, id: 'failure', status: 'failed' }])).status,
    'unverified'
  );
  await writeFile(join(root, 'build.txt'), 'build two');
  assert.equal((await reviewEvidence(project, ticket, [run])).status, 'unverified');
  await writeFile(join(root, 'build.txt'), 'build one');
  assert.equal(
    (await reviewEvidence({ ...project, testProfile: { ...project.testProfile, autoVerify: false } }, ticket, [run]))
      .status,
    'unverified'
  );
  assert.equal((await reviewEvidence(project, ticket, [{ ...run, report: { passed: true } }])).status, 'unknown');
});

test('worker claims and unmet criteria are not presented as independent or live verification', () => {
  const worker = String(
    evidenceMarkup({
      type: 'execute',
      result: {
        evidence: {
          criteria: [
            { id: 'AC1', status: 'met', evidence: 'Fixture only.' },
            { id: 'AC2', status: 'not_checked', evidence: '<script>unsafe</script>' }
          ]
        }
      }
    })
  );
  assert.match(worker, /not independent observations/);
  assert.match(worker, /Reported met/);
  assert.match(worker, /Not checked/);
  assert.match(worker, /unmet or unchecked/);
  assert.doesNotMatch(worker, /<script>/);
  const checks = String(
    evidenceMarkup({
      type: 'verification',
      ticketId: 'ticket',
      revision: 1,
      report: {
        passed: true,
        checks: [{ kind: 'native-smoke', name: 'Demo', passed: true, nativeBuild: '8', nativeVersion: '0.1' }],
        limitations: ['Offline fixture only.']
      }
    })
  );
  assert.match(checks, /Version 0.1 \(build 8\)/);
  assert.match(checks, /General app checks/);
  assert.match(checks, /Offline fixture only/);
});
