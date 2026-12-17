import test from 'node:test';
import assert from 'node:assert/strict';
import {
  allowsInbox,
  assertInboxMission,
  inboxPolicy,
  priorInboxResult,
  setInboxPolicy
} from '../lib/inbox-policy.mjs';
import { outcomeScope, workerProject } from '../lib/mission-budget.mjs';
import { inboxControls } from '../public/authenticated-pair.js';
import { nextPairNumber } from '../lib/build-comparison.mjs';

function fixture() {
  const path = '/fixture',
    project = {
      id: 'p',
      workspace: 'personal',
      updatedAt: 'v1',
      autonomy: 'L4',
      isolation: 'ticket',
      path,
      permissions: [],
      folderAccess: { mode: 'read-write', path },
      testProfile: { enabled: true, sources: ['App.swift'] },
      signing: {
        status: 'approved',
        projectPath: path,
        bundle: 'build/Peyton Mail.app',
        identityKind: 'apple-development',
        identitySha1: 'a'.repeat(40),
        approvedBy: 'owner'
      }
    };
  const settings = [],
    mission = {
      status: 'finished',
      runId: 'm',
      scope: outcomeScope(project),
      ticketIds: ['t'],
      level: 'L4',
      projectId: 'p',
      limits: { maxMinutes: 1, maxTokens: 1000, localWorkers: true },
      startedAt: new Date().toISOString()
    };
  const app = {
    active: new Map(),
    autopilot: { status: () => mission },
    hasActive: () => false,
    store: {
      all: k => (k === 'local_settings' ? settings : []),
      put: (k, v) => {
        assert.equal(k, 'local_settings');
        settings.splice(0, settings.length, v);
      }
    }
  };
  const enable = { version: null, approve: true, enabled: true, expectedUpdatedAt: project.updatedAt };
  return { settings, app, project, enable, mission };
}

test('L4 Inbox permission binds project, signer, folder and profile and stays outside worker permissions', () => {
  const { app, project, enable, settings, mission } = fixture();
  assert.equal(inboxPolicy(project, settings).enabled, false);
  assert.throws(() => setInboxPolicy(app, project, { ...enable, approve: false }));
  assert.throws(() => setInboxPolicy(app, project, { ...enable, expectedUpdatedAt: 'old' }));
  const policy = setInboxPolicy(app, project, enable);
  assert.equal(policy.enabled, true);
  assert.throws(() => setInboxPolicy(app, project, enable));
  assert.deepEqual(workerProject(mission, 't', project).permissions, []);
  assert.equal(inboxPolicy(project, structuredClone(settings)).enabled, true);
  for (const patch of [
    { autonomy: 'L3' },
    { path: '/new' },
    { id: 'other' },
    { workspace: 'work' },
    { signing: { ...project.signing, identitySha1: 'b'.repeat(40) } },
    { testProfile: { ...project.testProfile, sources: ['App.swift', 'other'] } }
  ])
    assert(!inboxPolicy({ ...project, ...patch }, settings)?.enabled);
  assert.match(String(inboxControls(project, { inboxPolicies: [policy] }, mission)), /Turn off automatic checks/);
});

test('only active, in-budget L4 tickets can use the standing permission and revocation aborts the pair', () => {
  const { app, project, enable, mission } = fixture();
  const policy = setInboxPolicy(app, project, enable);
  Object.assign(mission, { status: 'running', inboxPolicy: policy.version, checkingInbox: 't' });
  const controller = new AbortController();
  app.active.set(mission.runId, controller);
  const current = () => assertInboxMission(app, project, { id: 't' }, mission);
  current();
  for (const patch of [
    { level: 'L3' },
    { ticketIds: [] },
    { status: 'stopped' },
    { inboxPolicy: 'other' },
    { offlineRecovery: true },
    { trial: {} },
    { recovery: {} },
    { heldOnly: true },
    { conflictRepair: {} },
    { projectId: 'other' }
  ])
    assert(!allowsInbox(policy, { ...mission, ...patch }, project, 't'));
  mission.startedAt = '2020-01-01';
  assert.throws(current);
  mission.startedAt = new Date().toISOString();
  assert.throws(() => setInboxPolicy(app, project, { ...enable, version: policy.version }));
  setInboxPolicy(app, project, { ...enable, version: policy.version, enabled: false });
  assert(controller.signal.aborted);
  assert.throws(current);
});

test('a fresh pair is reusable only for the same standing permission and failed or uncertain results hold', () => {
  const now = Date.now(),
    builds = [
      { build: '20', state: 'rendered', cdhash: 'a' },
      { build: '21', state: 'rendered', cdhash: 'b' }
    ];
  const record = {
    id: 'authenticated-pair:r',
    policy: 'v1',
    projectId: 'p',
    at: new Date(now).toISOString(),
    builds,
    passed: true
  };
  assert.equal(priorInboxResult(record, 'v1', now), 'reused');
  assert.equal(priorInboxResult(record, 'v2', now), undefined);
  assert.equal(priorInboxResult(record, 'v1', now + 86400000), undefined);
  assert.equal(priorInboxResult({ ...record, passed: false }, 'v1', now), 'held');
  assert.equal(priorInboxResult({ ...record, builds: [builds[0], builds[0]] }, 'v1', now), undefined);
  assert.equal(nextPairNumber([], [record], 'p', '18'), 22);
});
