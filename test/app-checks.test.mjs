import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { createApp } from '../server.mjs';
import { connectorPolicy, connectorPermission } from '../lib/app-connector.mjs';
import { grantPermission } from '../lib/project-permissions.mjs';
import { capabilityRecoveryKey } from '../lib/verification.mjs';
import { now } from '../lib/store.mjs';
import { attachmentGrant } from './fixtures/attachment-grant.mjs';
const until = async fn => {
  for (let n = 0; n < 1000; n++) {
    if (await fn()) return;
    await new Promise(r => setTimeout(r, 10));
  }
  throw Error('App recovery timed out');
};
let executable;
async function fixture(t, { unbound = false, legacy = false, paused = false } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'peyton-app-checks-'))),
    dataDir = root + '-data';
  await writeFile(join(root, 'App.swift'), '// synthetic');
  await writeFile(join(root, 'mode.txt'), 'needs-sign-in');
  if (!executable) {
    executable = resolve('.cache/app-connector/server-fixture');
    await promisify(execFile)('/usr/bin/xcrun', [
      'swiftc',
      '-parse-as-library',
      '-DPEYTON_CONNECTOR_TEST_LIVE',
      'scripts/connectors/PeytonAppConnector.swift',
      'test/fixtures/app-connector.swift',
      '-o',
      executable
    ]);
  }
  let baseline,
    source = 'source',
    calls = 0;
  const app = createApp({
    dataDir,
    connectionOptions: { env: {} },
    workers: {
      codex: async () => {
        calls++;
        return { outcome: 'completed', summary: 'Reviewed live app evidence', deliverables: [], questions: [] };
      }
    },
    checkCodex: async () => ({ available: true }),
    appConnectorOptions: {
      snapshot: async ({ ticket }) => ({
        bundle: root,
        executable,
        root,
        identity: { sha256: 'a'.repeat(64), version: '1.2.3', build: '7' },
        baseline,
        source,
        targets: 'targets'
      }),
      transport: { verify: async () => {} }
    }
  });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`,
    token = (await (await fetch(base + '/api/state')).json()).csrf;
  const request = async (path, body, method = 'POST', csrf = token) => {
    const response = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Peyton-Token': csrf },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    return { status: response.status, data: await response.json() };
  };
  const post = async (path, body) => {
    const result = await request(path, body);
    assert.equal(result.status, 200, JSON.stringify(result));
    return result.data;
  };
  let project = await post('/api/projects', {
    name: 'Synthetic app',
    workspace: 'personal',
    path: root,
    folderAccess: 'read-write',
    autonomy: 'L2',
    testProfile: {
      version: 1,
      enabled: true,
      sources: ['App.swift'],
      targets: ['App.swift'],
      native: { executable: 'App.swift' },
      commands: [{ kind: 'test', name: 'fixture', argv: ['/usr/bin/true'] }],
      autoVerify: false,
      completePhaseOnPass: false
    }
  });
  project = app.store.put('projects', {
    ...project,
    signing: { status: 'approved', projectPath: root, bundle: 'build/Peyton Mail.app', identitySha1: 'A'.repeat(40) }
  });
  let ticket = await post('/api/tickets', {
    projectId: project.id,
    title: 'Synthetic attachment',
    requirements: 'Check bounded attachment',
    acceptance: 'App saves it',
    phases: ['Build'],
    provider: 'codex'
  });
  baseline = {
    id: randomUUID(),
    type: 'verification',
    ticketId: ticket.id,
    revision: ticket.revision,
    status: 'succeeded',
    report: { passed: true, source: { sha256: 'source' }, targets: { sha256: 'targets' }, checks: [], limitations: [] },
    endedAt: now()
  };
  app.store.put('runs', { ...baseline, projectId: project.id, events: [] });
  // The production transport requires live mode. This explicit test override
  // substitutes a synthetic authority, never makes an account call.
  const grant = {
    ...grantPermission(project, { ...connectorPermission, approve: true }),
    sourceTicketId: ticket.id,
    ...(!unbound ? { appConnector: connectorPolicy(project, ticket.id) } : {}),
    ...(legacy
      ? {
          resource: 'Peyton Mail · one owner-selected [Peyton test] Gmail message',
          limits: 'Use only build 104 and the message the owner selects.'
        }
      : {})
  };
  app.store.put('projects', { ...project, permissions: [grant] });
  ticket = app.store.put('tickets', {
    ...ticket,
    ...(!unbound ? { appConnector: { grantId: grant.id, revision: ticket.revision, status: 'queued' } } : {}),
    executionBlocker: {
      kind: 'capability_unavailable',
      owner: 'peyton',
      runId: randomUUID(),
      phaseId: ticket.phases[0].id,
      revision: ticket.revision,
      reason: 'Need connector',
      nextAction: 'Use native app'
    },
    condition: 'blocked'
  });
  // App protocol mode is deliberately live in this fixture executable only when
  // explicitly requested by its synthetic mode file (no credentials exist).
  await writeFile(join(root, 'mode.txt'), 'live-needs-sign-in');
  if (paused) await post('/api/queue/settings', { paused: true });
  const job = await post('/api/queue', { ticketId: ticket.id, mode: 'continue' });
  return {
    app,
    root,
    project,
    ticket,
    grant,
    job,
    post,
    request,
    base,
    token,
    setSource: value => {
      source = value;
    },
    get calls() {
      return calls;
    },
    baseline,
    key: await capabilityRecoveryKey(project, ticket)
  };
}

test(
  'an explicit missing-message retry preserves consumed history, rejects stale or uncertain evidence and starts no AI work',
  { skip: process.platform !== 'darwin' },
  async t => {
    const f = await fixture(t, { paused: true, unbound: true });
    const source = attachmentGrant(f.project, f.ticket);
    f.app.store.put('projects', { ...f.app.store.get('projects', f.project.id), permissions: [source] });
    const mission = {
      id: `autopilot:${f.project.id}`,
      projectId: f.project.id,
      runId: randomUUID(),
      status: 'stopped',
      stopKind: 'stopped',
      stopReason: 'The time cap was reached.',
      stoppedAt: now(),
      startedAt: '2020-01-01T00:00:00.000Z',
      limits: { maxMinutes: 1, maxTokens: 1 },
      ticketIds: [f.ticket.id]
    };
    f.app.store.put('local_settings', mission);
    const path = `/api/tickets/${f.ticket.id}/app-connector`;
    const original = (await f.request(path + '/save-as-preview', undefined, 'GET')).data;
    await f.post(path, {
      approve: true,
      mode: 'save-as',
      signature: original.signature,
      selector: 'read-peyton-test',
      destination: 'ticket-root',
      checkOnly: true
    });
    assert.equal((await f.request(path + '/retry-preview', undefined, 'GET')).status, 409);
    await writeFile(join(f.root, 'mode.txt'), 'no-test-message');
    await f.post('/api/queue/settings', { paused: false });
    await until(() => f.app.store.get('tickets', f.ticket.id).appConnector.status === 'failed');
    await until(() => !f.app.store.get('queue', f.job.id).appConnectorOnly);
    await f.post('/api/queue/settings', { paused: true });
    const used = structuredClone(f.app.store.get('local_settings', `app-check:${source.id}`));
    const failed = f.app.store.get('tickets', f.ticket.id),
      oldGrant = failed.appConnector.grantId;
    f.app.store.put('tickets', {
      ...failed,
      appConnector: {
        ...failed.appConnector,
        detail: 'The app check stopped. An attempted operation will not be repeated automatically.'
      }
    });
    assert.equal((await f.request(path + '/retry-preview', undefined, 'GET')).status, 409);
    f.app.store.put('tickets', failed);
    const preview = (await f.request(path + '/retry-preview', undefined, 'GET')).data;
    assert.equal((await f.request(path + '/retry', { signature: preview.signature })).status, 403);
    assert.equal((await f.request(path + '/retry', { approve: true, signature: 'stale' })).status, 409);
    assert.equal(
      (await f.request(path + '/retry', { approve: true, signature: preview.signature }, 'POST', 'wrong')).status,
      403
    );
    f.setSource('changed');
    assert.equal((await f.request(path + '/retry', { approve: true, signature: preview.signature })).status, 409);
    f.setSource('source');
    await f.post(path + '/retry', { approve: true, signature: preview.signature });
    const updated = f.app.store.get('projects', f.project.id),
      retryGrant = updated.permissions.at(-1);
    assert.equal(retryGrant.retryOf, oldGrant);
    assert.equal(retryGrant.retryRunId, used.operationId);
    assert.equal(updated.permissions.find(g => g.id === oldGrant).status, 'revoked');
    assert.deepEqual(f.app.store.get('local_settings', `app-check:${source.id}`), used);
    assert.equal((await f.request(path + '/retry', { approve: true, signature: preview.signature })).status, 409);
    await writeFile(join(f.root, 'mode.txt'), 'backend-failed');
    await f.post('/api/queue/settings', { paused: false });
    await until(() => f.app.store.get('tickets', f.ticket.id).appConnector.status === 'failed');
    await until(() => !f.app.store.get('queue', f.job.id).appConnectorOnly);
    await f.post('/api/queue/settings', { paused: true });
    const retryUsage = structuredClone(f.app.store.get('local_settings', `app-check:${retryGrant.id}`));
    const output = join(f.root, `attachment-${retryUsage.operationId}.bin`);
    await writeFile(output, 'synthetic already-existing output');
    assert.equal((await f.request(path + '/retry-preview', undefined, 'GET')).status, 409);
    await rm(output);
    const fixedPreview = (await f.request(path + '/retry-preview', undefined, 'GET')).data;
    assert.equal(fixedPreview.reason, 'app-failure');
    await f.post(path + '/retry', { approve: true, signature: fixedPreview.signature });
    const finalGrant = f.app.store.get('projects', f.project.id).permissions.at(-1);
    assert.equal(finalGrant.retryOf, oldGrant);
    assert.equal(finalGrant.retryAfterGrantId, retryGrant.id);
    assert.deepEqual(f.app.store.get('local_settings', `app-check:${retryGrant.id}`), retryUsage);
    await writeFile(join(f.root, 'mode.txt'), 'save-as');
    await f.post('/api/queue/settings', { paused: false });
    await until(() => f.app.store.get('tickets', f.ticket.id).appConnector.status === 'passed');
    await until(() => !f.app.store.get('queue', f.job.id).appConnectorOnly);
    assert.deepEqual(f.app.store.get('local_settings', `app-check:${source.id}`), used);
    assert.notEqual(f.app.store.get('local_settings', `app-check:${retryGrant.id}`).operationId, used.operationId);
    assert.equal(f.app.store.where('runs', 'ticketId', f.ticket.id).filter(r => r.appConnector).length, 3);
    assert.equal(f.app.store.get('runs', retryUsage.operationId).status, 'failed');
    assert.deepEqual(f.app.store.get('local_settings', `app-check:${retryGrant.id}`), retryUsage);
    assert.ok(f.app.store.get('local_settings', `app-check:${finalGrant.id}`).operationId);
    assert.equal(f.app.store.get('runs', used.operationId).status, 'failed');
    assert.deepEqual(f.app.store.get('local_settings', mission.id), mission);
    assert.equal(f.calls, 0);
    assert.equal(f.app.store.get('queue', f.job.id).status, 'paused');
    assert.notEqual(f.app.store.get('tickets', f.ticket.id).status, 'done');
    assert.equal((await f.request(path + '/retry-preview', undefined, 'GET')).status, 409);
  }
);

test(
  'the corrected Save As flow retains original actions, consumes the source operation once and returns minimal evidence',
  { skip: process.platform !== 'darwin' },
  async t => {
    const f = await fixture(t, { paused: true, unbound: true });
    const source = attachmentGrant(f.project, f.ticket);
    f.app.store.put('projects', { ...f.app.store.get('projects', f.project.id), permissions: [source] });
    const preview = await f.request(`/api/tickets/${f.ticket.id}/app-connector/save-as-preview`, undefined, 'GET');
    assert.equal(preview.status, 200);
    assert.deepEqual(preview.data.permission.actions, source.actions);
    assert.equal(f.app.store.get('projects', f.project.id).permissions[0].status, 'approved');
    const body = { approve: true, mode: 'save-as', signature: preview.data.signature };
    assert.equal((await f.request(`/api/tickets/${f.ticket.id}/app-connector`, body)).status, 400);
    await f.post(`/api/tickets/${f.ticket.id}/app-connector`, {
      ...body,
      selector: 'read-peyton-test',
      destination: 'ticket-root'
    });
    const permissions = f.app.store.get('projects', f.project.id).permissions;
    assert.equal(permissions[0].status, 'revoked');
    assert.deepEqual(permissions[0].actions, source.actions);
    assert.equal(permissions[0].limits, source.limits);
    assert.equal(permissions[1].sourcePermissionId, source.id);
    await writeFile(join(f.root, 'mode.txt'), 'save-as-twice');
    await f.post('/api/queue/settings', { paused: false });
    await until(() => f.app.store.get('tickets', f.ticket.id).appConnector.status === 'passed');
    const run = f.app.store.where('runs', 'ticketId', f.ticket.id).find(r => r.appConnector);
    await until(() => f.app.store.get('runs', run.id).status === 'succeeded');
    const check = f.app.store.get('runs', run.id).report.checks.at(-1);
    assert.equal(check.fileAppeared, true);
    assert.equal(check.appBuild, '7');
    assert.equal(check.sha256, undefined);
    assert.equal(check.bytes, undefined);
    assert.equal(f.app.store.get('local_settings', `app-check:${source.id}`).operationId, run.id);
    assert.notEqual(f.app.store.get('tickets', f.ticket.id).status, 'done');
  }
);

test(
  'a target correction cannot reset a consumed legacy grant or alter an unknown scope',
  { skip: process.platform !== 'darwin' },
  async t => {
    const f = await fixture(t, { paused: true, unbound: true });
    const source = attachmentGrant(f.project, f.ticket);
    f.app.store.put('projects', {
      ...f.app.store.get('projects', f.project.id),
      permissions: [{ ...source, limits: source.limits + ' Extra constraint.' }]
    });
    assert.equal(
      (await f.request(`/api/tickets/${f.ticket.id}/app-connector/save-as-preview`, undefined, 'GET')).status,
      409
    );
    f.app.store.put('projects', { ...f.app.store.get('projects', f.project.id), permissions: [source] });
    f.app.store.put('local_settings', { id: `app-check:${source.id}`, operationId: randomUUID(), at: now() });
    assert.equal(
      (await f.request(`/api/tickets/${f.ticket.id}/app-connector/save-as-preview`, undefined, 'GET')).status,
      409
    );
    assert.equal(f.app.store.get('projects', f.project.id).permissions.length, 1);
    assert.equal(f.calls, 0);
  }
);

test(
  'one owner-requested native check can finish while an expired AI mission stays stopped',
  { skip: process.platform !== 'darwin' },
  async t => {
    const f = await fixture(t, { paused: true, unbound: true });
    const source = attachmentGrant(f.project, f.ticket);
    f.app.store.put('projects', { ...f.app.store.get('projects', f.project.id), permissions: [source] });
    const mission = {
      id: `autopilot:${f.project.id}`,
      projectId: f.project.id,
      runId: randomUUID(),
      status: 'stopped',
      stopKind: 'stopped',
      stopReason: 'The time cap was reached.',
      stoppedAt: now(),
      startedAt: '2020-01-01T00:00:00.000Z',
      limits: { maxMinutes: 1, maxTokens: 1 },
      ticketIds: [f.ticket.id]
    };
    f.app.store.put('local_settings', mission);
    const preview = (await f.request(`/api/tickets/${f.ticket.id}/app-connector/save-as-preview`, undefined, 'GET'))
      .data;
    assert.equal(preview.checkOnly, true);
    const body = {
      approve: true,
      mode: 'save-as',
      signature: preview.signature,
      selector: 'read-peyton-test',
      destination: 'ticket-root'
    };
    assert.equal((await f.request(`/api/tickets/${f.ticket.id}/app-connector`, body)).status, 409);
    await f.post(`/api/tickets/${f.ticket.id}/app-connector`, { ...body, checkOnly: true });
    await writeFile(join(f.root, 'mode.txt'), 'save-as');
    await f.post('/api/queue/settings', { paused: false });
    await until(() => f.app.store.get('tickets', f.ticket.id).appConnector.status === 'passed');
    await until(() => !f.app.store.get('queue', f.job.id).appConnectorOnly);
    const job = f.app.store.get('queue', f.job.id);
    assert.equal(job.status, 'paused');
    assert.match(job.reason, /AI mission was not restarted/);
    assert.equal(f.calls, 0);
    assert.deepEqual(f.app.store.get('local_settings', mission.id), mission);
    assert.notEqual(f.app.store.get('tickets', f.ticket.id).status, 'done');
  }
);

test(
  'an identical project permission automatically binds and runs without another approval, honoring pauses',
  { skip: process.platform !== 'darwin' },
  async t => {
    const f = await fixture(t, { unbound: true, paused: true });
    const before = f.app.store.get('projects', f.project.id).permissions;
    await f.post(`/api/queue/${f.job.id}/pause`, {});
    await writeFile(join(f.root, 'mode.txt'), 'live-ready');
    await f.post('/api/queue/settings', { paused: false });
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(f.calls, 0);
    assert.equal(f.app.store.where('runs', 'ticketId', f.ticket.id).filter(r => r.appConnector).length, 0);
    assert.equal(f.app.store.get('queue', f.job.id).status, 'paused');
    await f.post(`/api/queue/${f.job.id}/resume`, {});
    await until(() => f.app.store.get('tickets', f.ticket.id).appConnector?.status === 'passed');
    await until(() => f.calls > 0);
    assert.deepEqual(f.app.store.get('projects', f.project.id).permissions, before);
    assert.equal(before.length, 1);
    assert.equal(before[0].appConnector, undefined);
    assert.notEqual(f.app.store.get('tickets', f.ticket.id).status, 'done');
  }
);

test(
  'legacy attachment access is reported as approved but cannot authorize a different execution flow',
  { skip: process.platform !== 'darwin' },
  async t => {
    const f = await fixture(t, { unbound: true, legacy: true, paused: true });
    const state = (await f.request('/api/state', undefined, 'GET')).data;
    assert.equal(state.tickets.find(t => t.id === f.ticket.id).appCheckAccess.state, 'adapter-blocked');
    await f.post('/api/queue/settings', { paused: false });
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(f.app.store.get('tickets', f.ticket.id).appConnector, undefined);
    assert.equal(f.app.store.where('runs', 'ticketId', f.ticket.id).filter(r => r.appConnector).length, 0);
    assert.equal(f.calls, 0);
    assert.equal(f.app.store.get('projects', f.project.id).permissions.length, 1);
  }
);

test(
  'scoped app check resumes sign-in readiness and returns evidence to its worker without acceptance',
  { skip: process.platform !== 'darwin' },
  async t => {
    const f = await fixture(t);
    await until(() => f.app.store.get('tickets', f.ticket.id).appConnector.status === 'needs-sign-in');
    assert.equal(f.calls, 0);
    await writeFile(join(f.root, 'mode.txt'), 'live-ready');
    try {
      await until(() => f.app.store.get('tickets', f.ticket.id).appConnector.status === 'passed');
    } catch (error) {
      console.log(
        JSON.stringify(
          {
            ticket: f.app.store.get('tickets', f.ticket.id),
            runs: f.app.store.all('runs'),
            queue: f.app.store.all('queue')
          },
          null,
          2
        )
      );
      throw error;
    }
    await until(() => f.calls > 0);
    const ticket = f.app.store.get('tickets', f.ticket.id),
      run = f.app.store.where('runs', 'ticketId', ticket.id).find(r => r.appConnector);
    assert.equal(run.status, 'succeeded');
    assert.equal(run.capabilityRecovery.phaseCompleted, false);
    assert.equal(run.report.checks.at(-1).readPreserved, true);
    assert.notEqual(ticket.status, 'done');
    assert.equal(ticket.executionBlocker, undefined);
    assert.equal(f.app.store.get('local_settings', `app-check:${f.grant.id}`).operationId, run.id);
  }
);
test(
  'connector approval is explicit, stale and forged requests fail, real owner questions stay gated',
  { skip: process.platform !== 'darwin' },
  async t => {
    const f = await fixture(t);
    await f.post('/api/queue/settings', { paused: true });
    const forged = await f.request('/api/runs', {
      type: 'verification',
      ticketId: f.ticket.id,
      appConnector: { grant: f.grant, snapshot: { baseline: f.baseline, identity: { sha256: 'a' } } }
    });
    assert.equal(forged.status, 403);
    assert.equal(
      (await f.request(`/api/tickets/${f.ticket.id}/app-connector`, { approve: true, signature: 'stale' })).status,
      409
    );
    assert.equal(
      (await f.request(`/api/tickets/${f.ticket.id}/app-connector`, { approve: true }, 'POST', 'wrong')).status,
      403
    );
    f.app.store.put('tickets', {
      ...f.app.store.get('tickets', f.ticket.id),
      questions: [{ id: randomUUID(), question: 'Which product should be used?', answer: '' }]
    });
    await f.post('/api/queue/settings', { paused: false });
    await new Promise(r => setTimeout(r, 300));
    assert.equal(f.calls, 0);
    assert.equal(f.app.store.where('runs', 'ticketId', f.ticket.id).filter(r => r.appConnector).length, 0);
  }
);
test(
  'a persisted consumed operation cannot reconnect or run after a restart',
  { skip: process.platform !== 'darwin' },
  async t => {
    const f = await fixture(t);
    await f.post('/api/queue/settings', { paused: true });
    f.app.store.put('local_settings', { id: `app-check:${f.grant.id}`, operationId: randomUUID(), at: now() });
    await f.post('/api/queue/settings', { paused: false });
    await until(() => f.app.store.get('tickets', f.ticket.id).appConnector.status === 'failed');
    assert.equal(f.calls, 0);
    assert.equal(f.app.store.where('runs', 'ticketId', f.ticket.id).filter(r => r.appConnector).length, 0);
  }
);

test(
  'one explicit connector approval preserves old grants, rejects other owner gates and queues the saved plan',
  { skip: process.platform !== 'darwin' },
  async t => {
    const f = await fixture(t);
    await f.post('/api/queue/settings', { paused: true });
    const existing = { ...f.grant, id: randomUUID(), resource: 'Earlier narrow scope', appConnector: undefined };
    f.app.store.put('projects', { ...f.app.store.get('projects', f.project.id), permissions: [existing] });
    let ticket = f.app.store.get('tickets', f.ticket.id);
    delete ticket.appConnector;
    f.app.store.put('tickets', ticket);
    let preview = await f.request(`/api/tickets/${ticket.id}/app-connector/preview`, undefined, 'GET');
    assert.equal(preview.status, 200);
    assert.equal(preview.data.alreadyApproved, false);
    ticket = f.app.store.put('tickets', {
      ...ticket,
      questions: [{ id: randomUUID(), question: 'Which account should this project use?', answer: '' }]
    });
    assert.equal(
      (await f.request(`/api/tickets/${ticket.id}/app-connector`, { approve: true, signature: preview.data.signature }))
        .status,
      409
    );
    ticket = f.app.store.put('tickets', { ...ticket, questions: [] });
    preview = await f.request(`/api/tickets/${ticket.id}/app-connector/preview`, undefined, 'GET');
    const approved = await f.post(`/api/tickets/${ticket.id}/app-connector`, {
      approve: true,
      signature: preview.data.signature
    });
    const project = f.app.store.get('projects', f.project.id);
    assert.equal(project.permissions.length, 2);
    assert.deepEqual(project.permissions[0], JSON.parse(JSON.stringify(existing)));
    assert.equal(project.permissions[1].approvedBy, 'owner');
    assert.equal(project.permissions[1].appConnector.ticketId, ticket.id);
    assert.equal(approved.status, ticket.status);
    assert.equal(approved.appConnector.status, 'queued');
    assert.notEqual(approved.status, 'done');
    assert.equal(f.app.store.get('queue', f.job.id).status, 'queued');
    assert.equal(f.app.store.get('local_settings', 'queue').paused, true);
  }
);

test(
  'manual pauses and exhausted project missions prevent connector dispatch',
  { skip: process.platform !== 'darwin' },
  async t => {
    const f = await fixture(t);
    await f.post('/api/queue/settings', { paused: true });
    await f.post(`/api/queue/${f.job.id}/pause`, {});
    await writeFile(join(f.root, 'mode.txt'), 'live-ready');
    await f.post('/api/queue/settings', { paused: false });
    await new Promise(r => setTimeout(r, 300));
    assert.equal(f.app.store.where('runs', 'ticketId', f.ticket.id).filter(r => r.appConnector).length, 0);
    f.app.store.put('local_settings', {
      id: `autopilot:${f.project.id}`,
      projectId: f.project.id,
      status: 'stopped',
      stopKind: 'stopped',
      stopReason: 'Token cap reached',
      ticketIds: [f.ticket.id]
    });
    await f.post(`/api/queue/${f.job.id}/resume`, {});
    await new Promise(r => setTimeout(r, 300));
    assert.equal(f.calls, 0);
    assert.equal(f.app.store.where('runs', 'ticketId', f.ticket.id).filter(r => r.appConnector).length, 0);
  }
);

test('recovered ticket continuation retains the original mission time and token caps', async () => {
  const { missionBudgetAllows } = await import('../lib/mission-budget.mjs');
  const mission = {
    startedAt: '2026-01-01T00:00:00.000Z',
    ticketIds: ['t'],
    limits: { maxMinutes: 10, maxTokens: 1000 }
  };
  const clock = Date.parse('2026-01-01T00:05:00.000Z');
  assert.equal(missionBudgetAllows(mission, [], clock), true);
  assert.equal(missionBudgetAllows(mission, [], clock + 300000), false);
  assert.equal(
    missionBudgetAllows(
      mission,
      [{ ticketId: 't', startedAt: mission.startedAt, usage: { inputTokens: 900, outputTokens: 100 } }],
      clock
    ),
    false
  );
  assert.equal(
    missionBudgetAllows(
      mission,
      [{ ticketId: 'other', startedAt: mission.startedAt, usage: { inputTokens: 10000 } }],
      clock
    ),
    true
  );
});

test(
  'a real service restart marks interrupted app checks stopped and never replays their operation',
  { skip: process.platform !== 'darwin' },
  async t => {
    const f = await fixture(t);
    await f.post('/api/queue/settings', { paused: true });
    const ticket = f.app.store.get('tickets', f.ticket.id);
    f.app.store.put('tickets', { ...ticket, appConnector: { ...ticket.appConnector, status: 'running' } });
    f.app.store.put('local_settings', { id: `app-check:${f.grant.id}`, operationId: randomUUID(), at: now() });
    await f.app.close();
    f.app.close = async () => {};
    const restarted = createApp({
      dataDir: f.root + '-data',
      connectionOptions: { env: {} },
      workers: {
        codex: async () => {
          throw Error('Restart must not launch AI');
        }
      }
    });
    await new Promise(r => restarted.server.listen(0, '127.0.0.1', r));
    try {
      assert.equal(restarted.store.get('tickets', ticket.id).appConnector.status, 'failed');
      assert.match(restarted.store.get('tickets', ticket.id).appConnector.detail, /interrupted/);
      assert.equal(restarted.store.where('runs', 'ticketId', ticket.id).filter(r => r.appConnector).length, 0);
    } finally {
      await restarted.close();
    }
  }
);
