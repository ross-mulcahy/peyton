import test from 'node:test';
import assert from 'node:assert/strict';
import { diagnose, exploration, implementationContext, repairBudget } from '../lib/repair-diagnosis.mjs';
import { inspectEdit } from '../lib/verification-repair.mjs';

const read = (text, itemId = '') => ({ type: 'command_execution', text, itemId, status: 'completed', exitCode: 0 });
const path = 'Client.swift';
const events = [
  read("sed -n '20,60p' Client.swift"),
  read("sed -n '30,65p' Client.swift"),
  read("sed -n '32,51p;68,72p' Client.swift")
];
test('diagnosis detects overlapping and repeated reads but excludes duplicates, failures and progress', () => {
  assert.deepEqual(exploration(events, [path]), { reads: 3, repeated: 2, loop: true });
  const same = read('cat Client.swift', 'one');
  assert.equal(exploration([same, same, same], [path]).loop, false);
  assert.equal(exploration([events[0], events[1], { ...events[2], exitCode: 1 }], [path]).loop, false);
  assert.equal(exploration(events, []).loop, false);
  assert.equal(exploration([...events, { type: 'file_change', status: 'completed' }, events[0]], [path]).repeated, 0);
});
const file = text => ({ bytes: Buffer.from(text), mode: 420, hash: text });
test('diagnosis stores no source or commands, and directed work gets only current permitted excerpts', () => {
  const source = {
    hash: 'verified',
    files: new Map([
      [
        path,
        file(
          'func startConnector() {\nconnector.start()\naccountStore.load()\nlet password = "excluded"\nvalidChange()\n}'
        )
      ],
      ['Other.swift', file('func startConnector() { otherProject() }')]
    ])
  };
  const d = diagnose(source, [path], { missing: ['caller'], key: 'checked', host: 8, fixture: true }, events);
  assert.equal(d.observations[0].nearbyAccountRead, 3);
  assert.equal(d.history.loop, true);
  assert.doesNotMatch(JSON.stringify(d), /password|sed -n|validChange|otherProject/);
  const context = implementationContext(source, d, { index: [], excerpts: [] });
  assert.match(JSON.stringify(context), /validChange/);
  assert.doesNotMatch(JSON.stringify(context), /excluded|otherProject/);
});
test('test-only progress is resumable but never sufficient for final verification', () => {
  const paths = ['test_entry.swift', 'main.swift'],
    p = { testProfile: { sources: paths } };
  const source = (tests, main = 'original') => ({
    files: new Map([
      [paths[0], file(tests)],
      [paths[1], file(main)]
    ])
  });
  const before = source('expect(true)'),
    after = source('expect(true)\nexpect(check())');
  assert.equal(inspectEdit(before, after, p, true).testsOnly, true);
  assert.throws(() => inspectEdit(before, after, p), /No implementation/);
  assert.throws(() => inspectEdit(before, source('test.skip()'), p, true), /integrity/);
  assert.equal(inspectEdit(before, source('expect(check())', 'updated'), p).testsOnly, false);
});
test('progress releases implementation capacity while protecting measured review and charging every turn', () => {
  const state = {
    projectId: 'p',
    ticketIds: ['t'],
    status: 'running',
    startedAt: '2026',
    level: 'L4',
    limits: { maxTokens: 500000, ticketTokens: 500000 }
  };
  const history = [
    {
      projectId: 'p',
      ticketId: 't',
      benchmarkTextOnly: true,
      status: 'succeeded',
      type: 'review',
      startedAt: '2025',
      usage: { inputTokens: 48000, outputTokens: 1000 }
    }
  ];
  const cost = stage => repairBudget(state, history, 't', stage);
  assert.equal(cost('implementation').reserve, 63700);
  assert.ok(cost('explore').allowance < cost('tests').allowance);
  assert.ok(cost('tests').allowance < cost('implementation').allowance);
  history.push({ ticketId: 't', startedAt: '2027', usage: { inputTokens: 110000, outputTokens: 1000 } });
  assert.equal(cost('implementation').allowance, 325300);
  state.limits.ticketTokens = 175000;
  assert.equal(cost('implementation'), null);
});
