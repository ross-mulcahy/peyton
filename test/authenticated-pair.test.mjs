import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compareSessions,
  decodeInbox,
  inboxPermission,
  pairScope,
  runAuthenticatedPair
} from '../lib/authenticated-pair.mjs';
import { instrumentInbox } from '../lib/inbox-adapter.mjs';
import { digest } from '../lib/blocker-plan.mjs';
import { nextPairNumber } from '../lib/build-comparison.mjs';
import { authenticatedMarkup, testAuthenticatedPair } from '../public/authenticated-pair.js';

test('Inbox adapter only hooks the expected entry and never drives the GUI', () => {
  const line = '        if let status = KeychainProbe.runIfRequested(CommandLine.arguments.dropFirst()) {';
  assert.throws(() => instrumentInbox('other'));
  assert.throws(() => instrumentInbox(line + line));
  const source = instrumentInbox(line);
  assert.throws(() => instrumentInbox(source));
  assert(
    source.indexOf('SecKeychainSetUserInteractionAllowed(false)') < source.indexOf('KeychainAccountStore(operations:')
  );
  assert.match(source, /requiresIMAP: true/);
  assert.doesNotMatch(source, /mark_read|\.save\(|\.clear\(/);
  assert.match(source, /action: "preview"/);
  assert.match(source, /\.previewFetch/);
  assert.match(source, /inbox\.prefix\(6\)/);
  assert.match(source, /sample\.count == 2/);
  assert.match(source, /back\.preview == sample/);
  assert.match(source, /EmailWebView\.document/);
  assert.match(source, /allowsContentJavaScript = false/);
  assert.match(source, /\.nonPersistent\(\)/);
  assert.match(source, /scrollWidth/);
  assert.doesNotMatch(source, /takeSnapshot|markRead|\.print\(/);
});

test('Inbox protocol separates interaction, denied access, session failure and offline preflight', () => {
  const tag = Buffer.alloc(32).toString('base64');
  const ok = 'inbox-v2 42 rendered ' + tag + '\n';
  assert.deepEqual(decodeInbox(ok, 0, '42'), { state: 'rendered', tag });
  for (const state of ['interaction-required', 'access-denied', 'no-account', 'oauth', 'refresh']) {
    assert.deepEqual(decodeInbox('inbox-v2 42 ' + state + ' -\n', 1, '42'), { state });
  }
  assert.equal(decodeInbox('inbox-v2 42 offline -\n', 0, '42', true).state, 'offline');
  for (const args of [
    ['inbox-v1 42 refreshed ' + tag + '\n', 0, '42'],
    ['inbox-v2 42 refreshed ' + tag + '\n', 0, '42'],
    [ok, 0, '41'],
    [ok, 1, '42'],
    [ok, 0, '42', true],
    [ok + 'unexpected', 0, '42'],
    ['inbox-v2 42 offline -\n', 0, '42'],
    ['inbox-v2 42 rendered -\n', 0, '42'],
    ['private text', 1, '42']
  ]) {
    assert.deepEqual(decodeInbox(...args), { state: 'unknown' });
  }
});

test('the pair must match, retain no tags, and never retry an uncertain first result', async () => {
  for (const scenario of ['same', 'different', 'unknown', 'interaction-required', 'sign-in']) {
    const saved = [],
      calls = [];
    const pass = await compareSessions(
      [1, 2],
      async (n, nonce) => {
        assert.ok(saved.length);
        calls.push(nonce);
        if (n === 1 && !['same', 'different'].includes(scenario)) return { state: scenario };
        return { state: 'rendered', tag: n === 2 && scenario === 'different' ? 'other-tag' : 'private-tag' };
      },
      record => saved.push(record)
    );
    assert.equal(pass, scenario === 'same');
    assert.equal(calls.length, ['unknown', 'sign-in'].includes(scenario) ? 1 : 2);
    assert.equal(new Set(calls).size, 1);
    assert(!JSON.stringify(saved).includes('tag'));
    if (scenario === 'different') assert.equal(saved.at(-1)[1], 'different-account');
  }
});

test('one pair approval binds the project, ticket, adapter and reviewed tree and expires on reservation', async () => {
  const p = { id: 'p', path: '/project', updatedAt: 'a' },
    t = { id: 't', projectId: 'p', updatedAt: 'b' },
    spec = { tree: 'a' };
  const request = inboxPermission(t, spec);
  const receipt = {
    id: 'authenticated-pair:r',
    scope: digest(request),
    ticketId: t.id,
    projectId: p.id,
    builds: [{ build: '20' }, { build: '21' }]
  };
  const { approval } = pairScope(p, t, request, []);
  for (const args of [
    [p, t, request, [receipt]],
    [{ ...p, path: '/moved' }, t, request, []],
    [p, { ...t, updatedAt: 'c' }, request, []],
    [p, t, inboxPermission(t, { tree: 'b' }), []]
  ]) {
    assert.notEqual(pairScope(...args).approval, approval);
  }
  assert.equal(nextPairNumber([], [receipt], p.id, '10'), 22);
  await assert.rejects(runAuthenticatedPair({}, p, t, { approve: true, approval }), /changed/);
  t.authenticatedPair = { approval, last: { passed: false, builds: [{ build: '21', state: 'interaction-required' }] } };
  const markup = String(authenticatedMarkup(t));
  assert.match(markup, /macOS required interaction/);
  assert(!markup.includes(approval));
  await testAuthenticatedPair(t, (url, body) => {
    assert.equal(url, '/api/tickets/t/comparison');
    assert.deepEqual(body, { action: 'authenticated', expectedUpdatedAt: 'b', approve: true, approval });
  });
});
