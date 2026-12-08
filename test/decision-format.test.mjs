import test from 'node:test';
import assert from 'node:assert/strict';
import { decisionSchema, prepareDecision, validateDecision } from '../lib/decision-review.mjs';
import { assessment } from './decision-helpers.mjs';
const phases = [
  'Build the saved-account and reconnect behavior, update tests and documentation, and produce the native bundle.',
  'Verify offline, simulated, and native behavior on the rebuilt bundle. Record the owner’s live Inbox, Refresh, and relaunch observations for that build before final review.'
];
const draft = () => ({
  title: 'Remember connection',
  requirements: 'Keep settings locally and tokens in Keychain.',
  acceptance: 'Reconnect after relaunch.',
  phases
});
test('schema and runtime share field limits and phase-label repairs retain instructions verbatim', () => {
  assert.equal(decisionSchema.properties.revision.properties.phases.items.maxLength, 100);
  assert.equal(decisionSchema.properties.tickets.items.properties.requirements.maxLength, 20000);
  const raw = assessment({ action: 'revise', revision: draft() });
  assert.throws(() => validateDecision(raw), /revision.phases\[0\].*100 characters/);
  const { proposal, repairs } = prepareDecision(raw);
  assert.deepEqual(proposal.revision.phases, ['Build', 'Verify']);
  assert.equal(repairs.length, 2);
  for (const phase of phases) assert.ok(proposal.revision.requirements.includes(phase));
  assert.equal(raw.revision.phases[0], phases[0]);
  const follow = prepareDecision(assessment({ action: 'follow_up', tickets: [draft()] }));
  assert.equal(follow.proposal.tickets[0].phases[0], 'Build');
});
test('format repair never invents missing decisions or silently truncates requirements', () => {
  assert.throws(
    () => prepareDecision(assessment({ action: 'revise', revision: { ...draft(), requirements: 'x'.repeat(20000) } })),
    /revision.requirements/
  );
  assert.throws(
    () => prepareDecision(assessment({ action: 'revise', revision: { ...draft(), acceptance: '' } })),
    /revision.acceptance/
  );
  assert.throws(() => prepareDecision(assessment({ action: 'unsupported' })), /action is not supported/);
  assert.throws(() => prepareDecision(assessment({ action: 'clarify', questions: [] })), /at least one question/);
  assert.throws(() => validateDecision(assessment({ phaseId: null })), /phaseId/);
});

test('DeepSeek pricing status distinguishes an unsaved model from an expired confirmation', async () => {
  const { modelPriceStatus } = await import('../public/automation.js');
  const base = { connections: { deepseek: { model: 'deepseek-flash' } }, billingRates: [] };
  assert.equal(modelPriceStatus(base).status, 'missing');
  base.billingRates = [{ model: 'other', confirmedAt: new Date().toISOString() }];
  assert.equal(modelPriceStatus(base).status, 'missing');
  base.billingRates = [{ model: 'deepseek-flash', confirmedAt: 'invalid' }];
  assert.equal(modelPriceStatus(base).status, 'expired');
  base.billingRates[0].confirmedAt = new Date().toISOString();
  assert.equal(modelPriceStatus(base).status, 'confirmed');
  base.billingRates[0].confirmedAt = new Date(Date.now() - 31 * 86400000).toISOString();
  assert.equal(modelPriceStatus(base).status, 'expired');
});
