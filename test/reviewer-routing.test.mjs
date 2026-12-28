import test from 'node:test';
import assert from 'node:assert/strict';
import { createBilling } from '../lib/billing.mjs';
import { reviewApplies, reviewSettings, saveReviewSettings } from '../lib/code-review.mjs';
import { decisionProvider, prepareReviewer, reserveDecision } from '../lib/server/reviewer.mjs';
import { createStore } from '../lib/store.mjs';
import { temporaryWorkspace } from './temporary-workspace.mjs';

const project = { id: 'work-project', workspace: 'work' };
const ticket = { id: 'work-ticket', projectId: project.id, workspace: project.workspace };
const config = {
  workspace: 'work',
  enabled: true,
  provider: 'anthropic',
  deepseekMaxUsdPerTicket: 0.25,
  chatMaxUsdPerProjectDay: 0.01
};

async function fixture(t) {
  const { dir, cleanup } = await temporaryWorkspace(t, 'peyton-reviews-');
  const store = createStore(dir);
  cleanup.defer(() => store.close());
  store.put('projects', project);
  const credentials = { enabled: true, apiKey: 'fixture-only', model: 'claude-workshop-1' };
  const billing = createBilling(store);
  billing.saveRates({ rates: [{ model: credentials.model, inputUsd: 1, outputUsd: 1 }] });
  const app = {
    store,
    billing,
    settings: {
      privateConfig: provider => (provider === 'anthropic' ? { ...credentials } : {}),
      publicStatus: () => ({ lastCheck: null })
    },
    refreshRate: async () => {},
    allowedProviders: () => ['anthropic', 'codex']
  };
  return { app, store, credentials };
}

test('a failed connection check or depleted credit stops a paid route even with confirmed prices', async t => {
  const { app, store, credentials } = await fixture(t);
  saveReviewSettings(store, { ...config, allowPaidDecisions: true });
  const run = { type: 'decision', model: credentials.model, provider: 'anthropic', allowEdits: false };
  for (const lastCheck of [{ ok: false }, { ok: true, creditAvailable: false }]) {
    app.settings.publicStatus = () => ({ lastCheck });
    await assert.rejects(
      prepareReviewer(app, { project, ticket, purpose: 'review', prompt: 'hello' }),
      /available credit/
    );
    assert.throws(() => reserveDecision(app, ticket, run, 'hello', app.settings, credentials), /available credit/);
  }
});

test('legacy reviewer settings migrate independently and never grant automatic decisions', async t => {
  const { store, app } = await fixture(t);
  store.put('local_settings', {
    id: 'review',
    enabled: true,
    provider: 'codex',
    deepseekMaxUsdPerTicket: 0,
    allowPaidDecisions: true
  });
  assert.equal(reviewSettings(store, 'work').provider, 'codex');
  assert.equal(reviewSettings(store, 'personal').allowPaidDecisions, false);
  const change = { provider: 'codex', allowEdits: true, changedFiles: 1, phase: { name: 'Build' } };
  saveReviewSettings(store, { ...config, workspace: 'personal', enabled: false });
  assert.equal(reviewApplies(store, { ...change, workspace: 'work' }), true);
  assert.equal(reviewApplies(store, { ...change, workspace: 'personal' }), false);
  assert.equal(decisionProvider(app, ticket), 'codex');
  for (const provider of ['openrouter', 'auto', 'codex'])
    assert.throws(() => saveReviewSettings(store, { ...config, provider, allowPaidDecisions: true }));
  saveReviewSettings(store, { ...config, allowPaidDecisions: true });
  assert.equal(decisionProvider(app, ticket), 'anthropic');
  assert.throws(() => decisionProvider(app, { ...ticket, goalRunId: 'subscription-goal' }), /unavailable/);
  assert.equal(reviewSettings(store, 'personal').enabled, false);
});

test('one allowance includes prior reviews, guidance, decisions, deleted records and unconfirmed charges', async t => {
  const { app, store } = await fixture(t);
  saveReviewSettings(store, config);
  for (const [type, billing] of [
    ['review', { accountedUsd: 0.1 }],
    ['guidance', { accountedUsd: 0.05 }],
    ['decision', { reservationUsd: 0.1, uncertain: true }]
  ])
    store.put('runs', {
      id: type,
      type,
      billing,
      projectId: project.id,
      ticketId: ticket.id,
      deletedAt: new Date().toISOString()
    });
  for (const purpose of ['review', 'guidance'])
    await assert.rejects(prepareReviewer(app, { project, ticket, purpose, prompt: 'summary' }), /allowance/);
  const other = await prepareReviewer(app, {
    project,
    ticket: { ...ticket, id: 'other' },
    purpose: 'review',
    prompt: 'summary'
  });
  assert.equal(other().reservation.spentBeforeUsd, 0);
});

test('a concurrent chat reservation, key rotation, revoked access or changed settings invalidate a prepared route', async t => {
  const { app, store, credentials } = await fixture(t);
  saveReviewSettings(store, config);
  const request = { project, purpose: 'chat', prompt: 'hello' };
  const [a, b] = await Promise.all([prepareReviewer(app, request), prepareReviewer(app, request)]);
  const { reservation } = a();
  store.put('runs', {
    id: 'chat',
    projectId: project.id,
    startedAt: new Date().toISOString(),
    type: 'chat',
    billing: reservation
  });
  assert.throws(() => b(), /allowance/);
  saveReviewSettings(store, { ...config, chatMaxUsdPerProjectDay: 0.25 });
  const rotated = await prepareReviewer(app, request);
  credentials.apiKey = 'rotated-fixture-key';
  assert.throws(() => rotated(), /connection/);
  const revoked = await prepareReviewer(app, request);
  app.allowedProviders = () => ['codex'];
  assert.throws(() => revoked(), /settings/);
  await assert.rejects(prepareReviewer(app, request), /not allowed/);
  app.allowedProviders = () => ['anthropic'];
  const changed = await prepareReviewer(app, request);
  saveReviewSettings(store, { ...config, provider: 'auto' });
  assert.throws(() => changed(), /settings/);
  await assert.rejects(prepareReviewer(app, request), /Choose Anthropic/);
});

test('objective reviews and decisions cannot fall back to another recipient', async t => {
  const { app, store } = await fixture(t);
  const goal = { ...ticket, objectiveId: 'project-objective:one', objectiveGrant: 'one' };
  store.put('local_settings', {
    id: goal.objectiveId,
    workspace: project.workspace,
    projectId: project.id,
    grantId: 'one',
    provider: 'anthropic'
  });
  saveReviewSettings(store, config);
  assert.throws(() => decisionProvider(app, goal), /original reviewer/);
  for (const provider of ['auto', 'codex']) {
    saveReviewSettings(store, { ...config, provider });
    await assert.rejects(
      prepareReviewer(app, { project, ticket: goal, purpose: 'review', prompt: 'hello' }),
      /original reviewer/
    );
  }
});
