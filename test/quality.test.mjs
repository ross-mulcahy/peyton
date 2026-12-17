import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createStore } from '../lib/store.mjs';
import {
  challenges,
  saveQuality,
  regressionGaps,
  assertQualityGate,
  qaPolicy,
  qualityRequired
} from '../lib/quality.mjs';
import { qualityPlan } from '../lib/qa-plan.mjs';
import { mailCases, evaluateMail } from '../lib/qa-mail.mjs';
import { qualityPanel } from '../public/quality.js';

const project = {
  id: 'p',
  workspace: 'personal',
  name: 'Mail client',
  path: '/project',
  updatedAt: '1',
  testProfile: { sources: ['mail_backend.py'] }
};
test('QA selects project scenarios and keeps rejection coverage distinct from live evidence', () => {
  const plan = qualityPlan({ ...project, name: 'Invoicing and checkout for CRM SaaS WordPress' }, [
    {
      projectId: 'p',
      title: 'Preview',
      reviews: [{ id: 'one', decision: 'request_changes', feedback: 'private feedback' }]
    },
    { projectId: 'other', reviews: [{ id: 'two', decision: 'request_changes' }] }
  ]);
  assert.equal(plan.domains.length, 6);
  assert.ok(plan.cases.some(c => c.id === 'identity' && c.level === 3));
  assert.equal(plan.cases.filter(c => c.id.startsWith('rejection-')).length, 1);
  assert.ok(!JSON.stringify(plan).includes('private feedback'));
  const [input, expected] = challenges('a').cart;
  assert.equal(expected.totalCents, input.quantity * 1275 - 28);
  assert.ok(!('totalCents' in input));
  assert.equal(qualityPlan({ name: 'Note app' }, []).mail, false);
});
test('Generated, withheld, public and approved examples cannot pass on text alone', () => {
  const cases = mailCases('a'),
    byId = id => cases.find(c => c.id === id);
  assert.notEqual(byId('unseen').expect, mailCases('b').find(c => c.held).expect);
  const result = { body: 'text', unsafe: false },
    view = { text: 'Featured story', structure: true };
  assert.equal(evaluateMail(byId('layout'), result, [view])[0], 'passed');
  for (const bad of [{ structure: false }, { overflow: true }, { borders: true }, { text: '' }])
    assert.equal(evaluateMail(byId('layout'), result, [view, { ...view, ...bad }])[0], 'failed');
  assert.equal(
    evaluateMail(byId('template'), result, [{ ...view, text: 'This is preheader text Call To Action' }])[0],
    'failed'
  );
  const conditional = byId('conditional-style');
  assert.match(conditional.html, /<style media="screen and/);
  const narrow = { width: 360, structure: true, text: conditional.expect + ' ' + conditional.mediaText };
  const wide = { width: 900, structure: true, text: 'Order details' };
  assert.equal(evaluateMail(conditional, result, [narrow, wide])[0], 'passed');
  for (const text of [conditional.expect, conditional.mediaText])
    assert.equal(evaluateMail(conditional, result, [{ ...narrow, text }, wide])[0], 'failed');
  assert.equal(evaluateMail(conditional, result, [wide])[0], 'missing');
  assert.equal(evaluateMail(byId('privacy'), { unsafe: true })[0], 'failed');
  assert.equal(evaluateMail(byId('attachment'), result)[0], 'missing');
  const sample = { unsafe: false, words: 3, sourceHTML: true, formatted: true, retained: 80 };
  assert.equal(evaluateMail({ private: true }, sample)[0], 'passed');
  assert.equal(evaluateMail({ private: true }, { ...sample, retained: 20 })[0], 'missing');
  assert.equal(evaluateMail({ private: true }, { ...sample, formatted: false })[0], 'failed');
});
test('QA opens only reproduced, grouped findings, reuses existing tickets and preserves the baseline across missing results', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'qa-findings-'));
  const store = createStore(dir);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const app = { store, queue: { preferences: () => ({ paused: false }) } };
  store.put('projects', project);
  const existing = store.newTicket(project, { title: 'Remove borders from layout tables' });
  const rows = ['mail-cid', 'mail-accessibility', 'mail-layout', 'hidden', 'private', 'earlier'].map(id => ({
    id,
    title: '<script>',
    level: 1,
    detail: 'problem',
    status: id === 'earlier' ? 'passed' : 'failed',
    reproduced: id !== 'hidden',
    source: id === 'private' ? 'Approved file' : 'Generated MIME'
  }));
  const receipt = {
    folder: project.path,
    projectId: project.id,
    projectUpdatedAt: '1',
    fingerprint: 'abc',
    at: '1',
    rows,
    captures: {},
    domains: [],
    references: []
  };
  assert.equal(qualityRequired(store, project, []), false);
  saveQuality(app, project, receipt);
  saveQuality(app, project, receipt);
  assert.equal(qualityRequired(store, project, []), true);
  assert.equal(store.all('tickets').length, 2);
  const ticket = store.all('tickets').find(t => t.qaDefect);
  assert.equal(ticket.status, 'inbox');
  assert.throws(() => assertQualityGate(project, ticket), /retest/);
  const baseline = qaPolicy(store, project);
  assert.equal(baseline.links.length, 3);
  assert.deepEqual(regressionGaps(baseline, rows, [existing]), ['mail-layout']);
  assert.deepEqual(regressionGaps(baseline, rows, [ticket]), ['mail-cid', 'mail-accessibility']);
  assert.deepEqual(regressionGaps(baseline, rows, []), []);
  assert.deepEqual(
    regressionGaps(
      baseline,
      rows.map(r => ({ ...r, status: 'passed' })),
      [ticket]
    ),
    []
  );
  const markup = String(qualityPanel(project, { quality: [baseline] }, String, false));
  assert.ok(!markup.includes('<script>') && markup.includes('Open correction'));
  saveQuality(app, project, { ...receipt, rows: [] });
  assert.deepEqual(regressionGaps(qaPolicy(store, project), [], [existing]), ['earlier', 'mail-layout']);
  assert.throws(() => saveQuality(app, project, { ...receipt, gaps: ['earlier'] }, [ticket]), /earlier/);
  assert.equal(qaPolicy(store, { ...project, path: '/elsewhere' }), undefined);
});
