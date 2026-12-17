import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { connectorPolicy, connectorPermission, connectorUsageKey } from '../lib/app-connector.mjs';
import {
  hostEvidence,
  reviewChecks,
  verificationRoute,
  heldVerification,
  localReviewCheck
} from '../lib/verification-routing.mjs';
import { verificationStamp } from '../lib/autonomy.mjs';
import { createQueue } from '../lib/queue.mjs';
import { outcomeScope } from '../lib/mission-budget.mjs';
import { createStore } from '../lib/store.mjs';
import { temporaryWorkspace } from './temporary-workspace.mjs';
import { ticketStatusSummary, primaryAction } from '../public/ui-state.js';
import { appConnectorMarkup } from '../public/app-connector.js';

function setup() {
  const p = {
    id: 'p',
    workspace: 'personal',
    autonomy: 'L4',
    path: '/private/project',
    signing: {
      status: 'approved',
      projectPath: '/private/project',
      bundle: 'build/Peyton Mail.app',
      identitySha1: 'A'.repeat(40)
    }
  };
  const t = {
    id: randomUUID(),
    revision: 2,
    projectId: p.id,
    workspace: p.workspace,
    acceptance: 'Run a live check.',
    status: 'ready',
    questions: [],
    phases: [{ id: 'one', name: 'Build', status: 'pending' }]
  };
  const grant = {
    id: randomUUID(),
    projectId: p.id,
    projectPath: p.path,
    sourceTicketId: t.id,
    approvedBy: 'owner',
    status: 'approved',
    ...connectorPermission,
    appConnector: connectorPolicy(p, t.id)
  };
  p.permissions = [grant];
  t.appConnector = { grantId: grant.id, status: 'passed', revision: 2, detail: 'private connector report' };
  const check = {
    type: 'verification',
    id: 'operation',
    projectId: p.id,
    ticketId: t.id,
    revision: 2,
    status: 'succeeded',
    appConnector: { grantId: grant.id, appHash: 'a'.repeat(64) },
    report: {
      passed: true,
      checks: [
        { kind: 'native-smoke', passed: true, nativeBuild: '15' },
        { kind: 'code-signing', passed: true, identitySha1: p.signing.identitySha1 },
        { kind: 'app-connector', passed: true, appBuild: '15', sha256: 'private hash', details: 'private message' },
        { kind: 'inbox-content', state: 'rendered', passed: true, nativeBuild: '15' }
      ]
    }
  };
  const usage = { id: connectorUsageKey(grant), operationId: check.id };
  const store = { all: () => [usage], where: () => [check] };
  return { store, p, t, grant, check, usage };
}
const gap = {
  severity: 'blocker',
  breaks: 'AC2',
  issue: 'The live test uses demo data. No live result for the exact build.',
  fix: 'Run the signed-in check with permission.'
};
const boundary = {
  severity: 'blocker',
  breaks: 'AC2',
  issue: 'The supplied code shows no verification of the owner grant or destination.',
  fix: 'Bind to a grant or provide evidence that the launcher enforces it.'
};
const review = {
  verdict: 'changes_requested',
  criteria: [{ id: 'AC2', status: 'unclear' }],
  findings: [gap, boundary]
};
test('AU-83 host facts distinguish a consumed earlier operation, signed rendering and the reviewed copy without disclosing private data', () => {
  const { store, p, t, grant, check, usage } = setup();
  const current = hostEvidence(store, p, t, { check });
  assert.equal(current.connector.currentOperation, 'passed');
  assert.equal(current.inboxRendering, true);
  const copy = hostEvidence(store, p, t, { check, copy: { bundle: { build: '15' } } });
  assert.equal(copy.connector.currentOperation, 'unverified');
  assert.equal(copy.connector.authority, 'spent');
  assert.equal(copy.connector.historicalBuild, '15');
  assert.equal(copy.inboxRendering, false);
  const text = reviewChecks('local tests', copy);
  assert.match(text, /Peyton launcher/);
  for (const omit of [grant.id, grant.resource, grant.appConnector.identitySha1, 'private', 'operationId', t.id])
    assert.ok(!text.includes(omit));
  usage.operationId = 'other';
  assert.equal(hostEvidence(store, p, t, { check }).connector.currentOperation, 'unverified');
  grant.status = 'revoked';
  assert.equal(hostEvidence(store, p, t, { check }).connector.authority, 'unavailable');
  assert.equal(hostEvidence(store, p, t, { check }).connector.currentOperation, 'unverified');
  assert.equal(hostEvidence(store, p, { ...t, revision: 3 }, { check }).connector.historicalBuild, null);
  assert.equal(hostEvidence(store, { ...p, workspace: 'other' }, t, { check }), undefined);
});
test('AU-84 a disputed host boundary stays open. Mixed product defects still need repair', () => {
  const { store, p, t } = setup();
  const facts = hostEvidence(store, p, t, { copy: { bundle: { build: '16' } } });
  const route = verificationRoute(t, review, facts);
  assert.equal(route.kind, 'signed-build');
  assert.equal(route.boundary, true);
  assert.match(route.detail, /Build 15/);
  assert.match(route.title, /16/);
  const defect = { ...gap, issue: 'The app overwrites existing files.', fix: 'Reject an existing path.' };
  assert.equal(verificationRoute(t, { ...review, findings: [gap, defect] }, facts), undefined);
  assert.equal(verificationRoute(t, { ...review, criteria: [{ id: 'AC3', status: 'not_met' }] }, facts), undefined);
  assert.equal(verificationRoute(t, { ...review, verdict: 'approve', findings: [] }, facts).kind, 'signed-build');
  const data = { projects: [p], tickets: [t], runs: [], queue: [] };
  t.verificationRoute = route;
  assert.equal(ticketStatusSummary(t, data).owner, 'Peyton');
  assert.equal(primaryAction(t, data).label, 'View verification evidence');
  assert.equal(appConnectorMarkup(t, data), '');
});
test('AU-84 an evidence hold cannot count as approval and expires on a newer check', () => {
  const { p, t, check } = setup();
  t.condition = 'review_changes';
  const run = {
    ...check,
    id: 'review',
    type: 'review',
    phaseId: 'one',
    review: { verdict: 'approve' },
    verificationRoute: { kind: 'verification' }
  };
  const history = [{ ...check, type: 'execute', activityLedger: { files: ['a'] } }, check, run];
  assert.equal(heldVerification(t, history).kind, 'verification');
  assert.equal(verificationStamp(t, history), null);
  assert.equal(heldVerification(t, [...history, check]), undefined);
  assert.equal(heldVerification({ ...t, revision: 3 }, history), undefined);
  assert.equal(heldVerification({ ...t, projectId: p.id + '2' }, history), undefined);
});
test('AU-84 the real queue routes missing host evidence to one local verification before review', async t => {
  const { dir, cleanup } = await temporaryWorkspace(t, 'peyton-route-');
  const store = createStore(dir);
  cleanup.defer(() => store.close());
  const p = store.put('projects', {
    id: 'p',
    name: 'Sample',
    workspace: 'personal',
    autonomy: 'L4',
    isolation: 'ticket',
    path: dir,
    folderAccess: { path: dir, mode: 'read-write' },
    testProfile: { enabled: true },
    updatedAt: 'now'
  });
  const ticket = store.newTicket(p, {
    title: 'Save',
    requirements: 'One file',
    acceptance: 'Readable',
    provider: 'codex',
    phases: ['Build']
  });
  ticket.workCopy = { status: 'active', mode: 'ticket', folder: dir, path: dir + '/copy' };
  const phase = ticket.phases[0];
  phase.reviewPending = { revision: ticket.revision, buildRunId: 'edit' };
  ticket.condition = 'review_pending';
  ticket.status = 'ready';
  store.put('tickets', ticket);
  const edit = store.put('runs', {
    id: 'edit',
    type: 'execute',
    allowEdits: true,
    ticketId: ticket.id,
    phaseId: phase.id,
    revision: ticket.revision,
    projectId: p.id,
    status: 'succeeded',
    context: { project: { path: ticket.workCopy.path } },
    events: []
  });
  const mission = store.put('local_settings', {
    id: 'autopilot:p',
    projectId: p.id,
    level: 'L4',
    status: 'running',
    runId: 'mission',
    startedAt: new Date().toISOString(),
    scope: outcomeScope(p),
    limits: { maxMinutes: 5, maxTokens: 10000, ticketTokens: 10000 },
    ticketIds: [ticket.id]
  });
  const requests = [];
  const queue = createQueue({
    store,
    canRun: () => true,
    cancelRun: () => {},
    quote: async () => ({}),
    notify: () => {},
    startRun: async input => {
      requests.push(input);
      return { id: 'check' };
    }
  });
  cleanup.defer(() => queue.close());
  const job = store.put('queue', {
    ...queue.enqueue({ ticketId: ticket.id, mode: 'continue', accessMode: 'inherit' }),
    missionId: mission.runId
  });
  for (const patch of [{ manualPause: true }, { accessMode: 'read-only' }, { missionId: 'other' }])
    assert.equal(localReviewCheck(p, ticket, phase, { ...job, ...patch }, mission, [edit]), undefined);
  assert.equal(
    localReviewCheck(p, ticket, phase, job, mission, [edit, { postBuild: { buildRunId: 'edit', routed: true } }]),
    undefined
  );
  for (let i = 0; i < 50 && !requests.length; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(
    requests.map(r => r.type),
    ['verification'],
    store.get('queue', job.id).reason
  );
  assert.equal(store.get('tickets', ticket.id).phases[0].checksPending.routed, true);
});
