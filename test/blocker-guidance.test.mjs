import { test } from 'node:test';
import assert from 'node:assert/strict';
import { delivery } from '../public/delivery.js';
import { ticketStatusSummary } from '../public/ui-state.js';
import { homeBlockers, blockerGuidance, blockerMarkup, blockerActions } from '../public/blocker-guidance.js';

const project = { id: 'p', workspace: 'work', name: 'Notebook', autonomy: 'L3' };
const blocker = {
  owner: 'peyton',
  kind: 'capability_unavailable',
  reason: 'Missing cross-build checks and credential audit.',
  nextAction: 'Check <script> in a copy.'
};
const ticket = {
  id: 'abcde123',
  projectId: 'p',
  workspace: 'work',
  title: 'Save preferences',
  condition: 'blocked',
  status: 'ready',
  revision: 2,
  questions: [],
  phases: [{ id: 'phase', name: 'Verify', status: 'pending' }],
  dependencies: [],
  executionBlocker: blocker,
  acceptance:
    '1. Cover normal paths.\n2. In live use, open one signed build and then the next signed build. Check <settings>.'
};
const state = { tickets: [ticket], projects: [project], runs: [], queue: [] };
const briefing = data => String(homeBlockers(delivery(data, 'work', '9999').progress));
const guide = (t, data = state) => blockerGuidance(t, ticketStatusSummary(t, data), project);

test('AU-45 Home ranks outstanding holds by open direct and indirect dependants even when caught up', () => {
  const dep = { ...ticket, condition: '', executionBlocker: undefined, id: 'child', dependencies: [ticket.id] };
  const data = {
    ...state,
    tickets: [
      { ...ticket, id: 'other', title: 'Lower impact' },
      ticket,
      dep,
      { ...dep, id: 'grandchild', dependencies: ['child'] },
      { ...dep, id: 'done', status: 'done' },
      { ...ticket, id: 'deleted', deletedAt: 'today' },
      { ...ticket, id: 'foreign', workspace: 'other' },
      { ...ticket, id: 'finished', status: 'done' }
    ]
  };
  const page = briefing(data);
  assert.match(page, /Blocking progress · 2/);
  assert.match(page, /PT-ABCDE · Notebook · 2 tickets depend on this/);
  assert.match(page, /data-action="ticket" data-id="abcde123">Prepare builds/);
  assert.ok(page.indexOf('Save preferences') < page.indexOf('<details>'));
  assert.ok(page.indexOf('Lower impact') > page.indexOf('<details>'));
  assert.doesNotMatch(page, /deleted|foreign|finished/);
});

test('AU-45 separates technical recovery from live observation and escapes the saved text', () => {
  const current = guide(ticket);
  const page = String(blockerMarkup(current, 1));
  assert.match(page, /Peyton prepares the builds · 1 ticket depends/);
  assert.match(page, /automated signed build comparison and read-only audit/);
  assert.doesNotMatch(page, /Get two consecutive|Ask whoever|request separate copies/);
  assert.match(page, /In live use.*&lt;settings&gt;/);
  assert.match(page, /separate folders/);
  assert.match(page, /cannot clear the technical hold/);
  assert.doesNotMatch(page, /Cover normal paths|<settings>|<script>/);
  assert.match(page, /&lt;script&gt;/);
  const buttons = String(blockerActions(current));
  assert.match(buttons, /prepare-comparison/);
  assert.doesNotMatch(buttons, /record-observation/);
  const ready = guide({
    ...ticket,
    comparison: {
      id: 'pair',
      builds: [
        { build: '31', label: '1.0 · Build 31' },
        { build: '32', label: '1.0 · Build 32' }
      ]
    }
  });
  const instructions = String(blockerMarkup(ready, 1));
  assert.match(instructions, /Show Build 31 in Finder/);
  assert.match(instructions, /Show Build 32 in Finder/);
  assert.match(String(blockerActions(ready)), /record-observation/);
  assert.doesNotMatch(buttons, /Ready|manual-phase|accept/);
  const simple = String(
    blockerMarkup(
      guide({ ...ticket, acceptance: 'Run tests.', executionBlocker: { ...blocker, reason: 'Missing report' } }),
      0
    )
  );
  assert.match(simple, /Missing report/);
  assert.doesNotMatch(simple, /signed|live check|two consecutive/);
});

test('AU-45 preserve higher priority running, question and live confirmation flows', () => {
  assert.equal(guide(ticket, { ...state, runs: [{ ticketId: ticket.id, status: 'running' }] }), null);
  assert.equal(guide({ ...ticket, questions: [{ question: 'Colour?' }] }), null);
  assert.equal(guide({ ...ticket, liveConfirmation: { status: 'artifact_unavailable' } }), null);
  assert.equal(guide({ ...ticket, status: 'done' }), null);
  assert.equal(briefing({ ...state, tickets: [] }), '');
});

test('AU-45 a matching recovery handoff still surfaces the owner check without claiming acceptance', () => {
  const receipt = { revision: 2, phaseId: 'phase', previousBlocker: blocker, missionId: 'm', runId: 'r' };
  const held = { ...ticket, condition: '', executionBlocker: undefined, recoveryReceipt: receipt };
  const job = { ticketId: ticket.id, status: 'paused', waitingOn: 'owner' };
  const data = { ...state, tickets: [held], queue: [job] };
  assert.match(briefing(data), /Peyton can prepare both signed apps/);
  const markup = String(blockerMarkup(guide(held, data), 0));
  assert.match(markup, /Peyton prepares the builds/);
  assert.match(markup, /In live use/);
  assert.doesNotMatch(markup, /How to unblock Peyton/);
  for (const change of [{ revision: 3 }, { phases: [{ id: 'different' }] }, { recoveryReceipt: null }])
    assert.equal(guide({ ...held, ...change }, data), null);
  assert.equal(guide(held, { ...data, queue: [{ ...job, manualPause: true }] }), null);
  assert.equal(guide(held, state), null);
});
test('AU-54 an owner report removes the repeat ask while the independent blocker stays visible', () => {
  const comparison = {
    id: 'pair',
    builds: [
      { build: '41', label: '1.0 · Build 41' },
      { build: '42', label: '1.0 · Build 42' }
    ],
    observation: { results: ['ok', 'failed <script>'] }
  };
  const item = { ...ticket, comparison };
  const data = { ...state, tickets: [item] };
  const shown = guide(item, data);
  const markup = String(blockerMarkup(shown, 0));
  assert.match(markup, /Observation saved for builds 41 and 42/);
  assert.match(markup, /failed &lt;script&gt;/);
  assert.match(markup, /read-only audit/);
  assert.doesNotMatch(markup, /Quit the first|Choose <strong>Record observation|<script>/);
  assert.doesNotMatch(String(blockerActions(shown)), /record-observation|prepare-comparison/);
  assert.match(briefing(data), /No repeat test needed/);
  const held = {
    ...item,
    condition: '',
    executionBlocker: undefined,
    recoveryReceipt: { revision: 2, runId: 'v', missionId: 'm', phaseId: 'phase', previousBlocker: blocker }
  };
  const summary = ticketStatusSummary(held, {
    ...data,
    tickets: [held],
    queue: [{ ticketId: ticket.id, status: 'paused', waitingOn: 'owner' }]
  });
  assert.equal(summary.owner, 'Peyton');
  assert.equal(summary.observationRecorded, true);
  assert.ok(!summary.observationPending);
});
