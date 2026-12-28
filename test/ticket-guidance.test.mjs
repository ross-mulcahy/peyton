import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { createApp } from '../server.mjs';
import { troubleSignals, troubleSignature, validateGuidance, guidancePrompt } from '../lib/ticket-guidance.mjs';
import { isTroubled } from '../lib/server/guidance.mjs';
import { guidanceMarkup } from '../public/ticket-guidance.js';

const guidance = {
  diagnosis: 'The ticket mixes safe rendering with a subjective "looks right" goal that no check verifies.',
  causes: [
    { cause: 'Vague acceptance: "render legibly".', evidence: 'Owner: "looks bad" twice while checks passed.' },
    { cause: 'Remote images are blocked, so newsletters look broken.', evidence: 'Owner feedback mentions images.' }
  ],
  actions: [
    {
      kind: 'split',
      title: 'Split safety from appearance',
      why: 'Objective work can be verified now; appearance needs your samples.',
      tickets: [
        {
          title: 'Sanitize HTML email',
          requirements: 'Sanitize and sandbox HTML.',
          acceptance: 'AC1: scripts never run.',
          phases: ['Build', 'Verify'],
          after: []
        },
        {
          title: 'Load remote images on request',
          requirements: 'Add a Show images button.',
          acceptance: 'AC1: images load only after the click.',
          phases: ['Build'],
          after: [0]
        },
        {
          title: 'Match newsletter fixtures',
          requirements: 'Render three fixtures.',
          acceptance: 'AC1: owner approves screenshots of the three fixtures.',
          phases: ['Build'],
          after: [0, 1]
        }
      ],
      requirements: '',
      acceptance: '',
      questions: []
    },
    {
      kind: 'sharpen',
      title: 'Make "legible" testable',
      why: 'Checks pass work you reject.',
      tickets: [],
      requirements: '',
      acceptance: 'AC1: body text is at least 14px.\nAC2: owner approves a screenshot of fixture A.',
      questions: []
    },
    {
      kind: 'ask_samples',
      title: 'Send two newsletters that look wrong',
      why: 'Peyton has no example of what "bad" means.',
      tickets: [],
      requirements: '',
      acceptance: '',
      questions: ['Which two newsletters look wrong today?']
    }
  ]
};

test('trouble signals count this revision only and name checks passing while the owner rejects', () => {
  const build = (id, revision) => ({
    id,
    type: 'execute',
    allowEdits: true,
    status: 'succeeded',
    phaseId: 'b',
    revision,
    startedAt: id,
    ticketId: 't',
    claimCheck: { passed: true },
    result: { outcome: 'completed', evidence: { filesChanged: ['a.js'] } }
  });
  const runs = [build('1', 1), build('2', 1), build('3', 2)].flatMap(r => {
    const ref = { ticketId: 't', revision: r.revision, phaseId: 'b', status: 'succeeded' };
    return [
      r,
      {
        ...ref,
        id: r.id + '-check',
        type: 'verification',
        postBuild: { buildRunId: r.id },
        report: { passed: true, checks: [{ kind: 'test', passed: true, tests: { status: 'observed', count: 1 } }] }
      },
      {
        ...ref,
        id: r.id + '-review',
        type: 'review',
        reviewOf: { buildRunIds: [r.id] },
        review: { verdict: 'approve', criteria: [{ id: 'AC1', status: 'met', evidence: 'Passed test.' }] }
      }
    ];
  });
  const ticket = {
    id: 't',
    status: 'ready',
    revision: 1,
    phases: [{ id: 'b', name: 'Build', status: 'pending', reviewFailures: 3 }],
    reviews: [
      { decision: 'request_changes', revision: 1, runIds: ['1'], feedback: 'looks bad' },
      { decision: 'request_changes', revision: 1, runIds: ['1', '2'], feedback: 'still bad' }
    ]
  };
  const signals = troubleSignals(ticket, runs);
  assert.deepEqual(
    signals.map(s => s.kind),
    ['repeated_rejections', 'checks_passed_owner_rejected', 'review_rounds_exhausted']
  );
  assert.ok(isTroubled(signals));
  assert.ok(troubleSignature(ticket, signals));
  // A new revision starts fresh; one verified rejection alone is a cause, not a trigger.
  const revised = { ...ticket, revision: 2, phases: [{ id: 'b', name: 'Build', status: 'pending' }] };
  assert.deepEqual(troubleSignals(revised, runs), []);
  const once = { ...ticket, phases: revised.phases, reviews: ticket.reviews.slice(0, 1) };
  assert.deepEqual(
    troubleSignals(once, runs).map(s => s.kind),
    ['checks_passed_owner_rejected']
  );
  assert.equal(isTroubled(troubleSignals(once, runs)), false);
  assert.deepEqual(troubleSignals({ ...ticket, status: 'done' }, runs), []);
  // Acceptance starts the count again: a reopened ticket is not repeated trouble.
  const reopened = {
    ...ticket,
    phases: revised.phases,
    reviews: [ticket.reviews[0], { decision: 'accept', revision: 1 }, ticket.reviews[1]]
  };
  assert.equal(isTroubled(troubleSignals(reopened, runs)), false);
});

test('guidance is validated per action kind and the prompt keeps a fixed prefix', () => {
  const valid = validateGuidance(guidance);
  assert.equal(valid.actions.length, 3);
  assert.deepEqual(valid.actions[0].tickets[2].after, [0, 1]);
  assert.equal(valid.actions[1].questions, undefined);
  const broken = structuredClone(guidance);
  broken.actions[0].tickets[1].after = [1];
  assert.throws(() => validateGuidance(broken), /may only name earlier tickets/);
  assert.throws(() => validateGuidance({ ...guidance, actions: [] }), /1–3 actions/);
  assert.throws(
    () => validateGuidance({ ...guidance, actions: [{ ...guidance.actions[2], questions: [] }] }),
    /1–5 questions/
  );
  const input = name => ({
    ticket: {
      title: name,
      requirements: 'R',
      acceptance: 'A',
      revision: 1,
      phases: [{ id: 'b', name: 'Build', status: 'pending' }],
      reviews: [{ decision: 'request_changes', revision: 1, phaseId: 'b', feedback: `${name} looks bad`, runIds: [] }]
    },
    project: { name: 'P' },
    runs: [],
    signals: [{ kind: 'repeated_rejections', text: 'Rejected twice.' }]
  });
  const a = guidancePrompt(input('One')),
    b = guidancePrompt(input('Two'));
  const prefix = a.slice(0, a.indexOf('PROJECT:'));
  assert.ok(prefix.includes('Return JSON matching this schema') && b.startsWith(prefix));
  assert.match(a, /One looks bad/);
  assert.match(a, /NEXT BUILD PLAN: .*Build/);
});

async function fixture(t, { reply = () => guidance, deepseek = false } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'peyton-guidance-')));
  await writeFile(join(root, 'app.js'), 'export const value = 1;\n');
  const calls = [];
  const worker = async ({ run, prompt, directory, onEvent }) => {
    if (run.missionId)
      onEvent({ type: 'usage', usage: { input_tokens: 20000, cached_input_tokens: 18000, output_tokens: 1991 } });
    calls.push({ type: run.type, provider: run.provider, prompt, directory, allowEdits: run.allowEdits });
    if (run.type === 'guidance') return reply();
    throw new Error('Only guidance runs in this fixture.');
  };
  const app = createApp({
    dataDir: root + '-data',
    connectionOptions: { env: {} },
    checkCodex: async () => ({ available: true }),
    workers: { codex: worker, deepseek: worker }
  });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
    await rm(root + '-data', { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`,
    token = (await (await fetch(base + '/api/state')).json()).csrf;
  const post = async (path, body, status = 200) => {
    const r = await fetch(base + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Peyton-Token': token },
      body: JSON.stringify(body)
    });
    const data = await r.json();
    assert.equal(r.status, status, JSON.stringify(data));
    return data;
  };
  if (deepseek) {
    await post('/api/connections/deepseek', { apiKey: 'fake-test-only', model: 'test-paid' });
    await post('/api/billing/rates', { rates: [{ model: 'test-paid', inputUsd: 1, outputUsd: 1 }] });
  }
  const project = await post('/api/projects', { name: 'Mail', workspace: 'personal', path: root });
  const ticket = await post('/api/tickets', {
    projectId: project.id,
    title: 'Display HTML email safely',
    requirements: 'Render HTML email safely and legibly.',
    acceptance: 'AC1: scripts never run.\nAC2: render legibly.',
    provider: 'codex',
    phases: ['Build', 'Verify']
  });
  const until = async fn => {
    for (let i = 0; i < 600; i++) {
      if (fn()) return;
      await new Promise(r => setTimeout(r, 10));
    }
    throw Error('Timed out');
  };
  const get = id => app.store.get('tickets', id);
  // Two owner change requests on the current revision, as the review route records them.
  const rejectTwice = () => {
    const current = get(ticket.id);
    app.store.put('tickets', {
      ...current,
      status: 'ready',
      reviews: [1, 2].map(n => ({
        id: randomUUID(),
        decision: 'request_changes',
        feedback: n === 1 ? 'Looks bad.' : 'Still looks bad, images are missing.',
        phaseId: current.phases[0].id,
        revision: current.revision,
        runIds: [],
        at: new Date().toISOString()
      }))
    });
  };
  return { app, post, project, ticket, until, get, calls, rejectTwice };
}

test('a struggling ticket gets guidance by itself, and Apply split revises it and creates ordered tickets', async t => {
  const f = await fixture(t);
  const dependent = await f.post('/api/tickets', {
    projectId: f.project.id,
    title: 'Ship the mail view',
    requirements: 'R',
    acceptance: 'A',
    dependencies: [f.ticket.id]
  });
  f.rejectTwice();
  await f.until(() => f.get(f.ticket.id).guidance?.status === 'ready');
  const ready = f.get(f.ticket.id);
  assert.equal(ready.guidance.requestedBy, 'peyton');
  assert.equal(ready.guidance.signals[0].kind, 'repeated_rejections');
  const run = f.app.store.get('runs', ready.guidance.runId);
  assert.equal(run.type, 'guidance');
  assert.equal(run.provider, 'codex');
  assert.equal(run.allowEdits, false);
  assert.match(f.calls[0].prompt, /Still looks bad, images are missing/);
  assert.match(f.calls[0].directory, /scratch/);
  // Nothing is applied by itself.
  assert.equal(f.get(f.ticket.id).title, 'Display HTML email safely');
  assert.match(guidanceMarkup(ready, { runs: [run], tickets: [] }), /Apply · create 2 tickets and revise this one/);

  // Workspaces with guidance (and independent review) runs still back up and restore-preview.
  const saved = await f.post('/api/backups', {});
  const backup = await (
    await fetch(`http://127.0.0.1:${f.app.server.address().port}/api/backups/${saved.id}/download`)
  ).json();
  await f.post('/api/backups/preview', { backup });
  const result = await f.post(`/api/tickets/${f.ticket.id}/guidance/${ready.guidance.id}/apply`, { index: 0 });
  assert.equal(result.createdTicketIds.length, 2);
  const revised = f.get(f.ticket.id);
  assert.equal(revised.title, 'Sanitize HTML email');
  assert.equal(revised.revision, 2);
  assert.equal(revised.revisionHistory.at(-1).title, 'Display HTML email safely');
  assert.equal(revised.guidance.status, 'applied');
  const [images, fixtures] = result.createdTicketIds.map(f.get);
  assert.deepEqual(images.dependencies, [f.ticket.id]);
  assert.deepEqual(fixtures.dependencies, [f.ticket.id, images.id]);
  assert.equal(fixtures.originTicketId, f.ticket.id);
  assert.deepEqual(f.get(dependent.id).dependencies, [f.ticket.id, images.id, fixtures.id]);
  // Applied guidance cannot be applied again, and the new revision has no trouble yet.
  await f.post(`/api/tickets/${f.ticket.id}/guidance/${ready.guidance.id}/apply`, { index: 1 }, 409);
  await new Promise(r => setTimeout(r, 100));
  assert.equal(f.calls.length, 1);
});

test('sharpen replaces acceptance and resets phases; ask_samples adds questions; dismiss hides it', async t => {
  const f = await fixture(t);
  await f.post(`/api/tickets/${f.ticket.id}/guidance`, {});
  await f.until(() => f.get(f.ticket.id).guidance?.status === 'ready');
  let current = f.get(f.ticket.id);
  assert.equal(current.guidance.requestedBy, 'owner');
  await f.post(`/api/tickets/${f.ticket.id}/guidance/${current.guidance.id}/apply`, { index: 2 });
  current = f.get(f.ticket.id);
  assert.equal(current.questions.at(-1).question, 'Which two newsletters look wrong today?');
  assert.equal(current.condition, 'needs_input');
  assert.equal(current.guidance.status, 'ready');
  await f.post(`/api/tickets/${f.ticket.id}/guidance/${current.guidance.id}/apply`, { index: 1 });
  current = f.get(f.ticket.id);
  assert.match(current.acceptance, /owner approves a screenshot of fixture A/);
  assert.equal(current.requirements, 'Render HTML email safely and legibly.');
  assert.ok(current.phases.every(p => p.status === 'pending'));
  assert.equal(current.revision, 2);

  await f.post(`/api/tickets/${f.ticket.id}/guidance`, {});
  await f.until(() => f.get(f.ticket.id).guidance?.status === 'ready');
  const id = f.get(f.ticket.id).guidance.id;
  await f.post(`/api/tickets/${f.ticket.id}/guidance/${id}/dismiss`, {});
  assert.equal(guidanceMarkup(f.get(f.ticket.id), { runs: [], tickets: [] }), '');
});

test('paid guidance spends only within the shared per-ticket allowance, then falls back to Codex', async t => {
  const f = await fixture(t, { deepseek: true });
  await f.post(`/api/tickets/${f.ticket.id}/guidance`, {});
  await f.until(() => f.get(f.ticket.id).guidance?.status === 'ready');
  const paid = f.app.store.get('runs', f.get(f.ticket.id).guidance.runId);
  assert.equal(paid.provider, 'deepseek');
  assert.equal(paid.billing.approval, 'automatic-review-allowance');

  await f.post('/api/review/settings', { enabled: true, provider: 'auto', deepseekMaxUsdPerTicket: 0 });
  await f.post(`/api/tickets/${f.ticket.id}/guidance`, {});
  await f.until(() => f.get(f.ticket.id).guidance?.status === 'ready');
  const free = f.app.store.get('runs', f.get(f.ticket.id).guidance.runId);
  assert.equal(free.provider, 'codex');
  assert.equal(free.billing, undefined);
});

test('invalid guidance fails without changing the ticket', async t => {
  const f = await fixture(t, { reply: () => ({ diagnosis: 'x', causes: [], actions: [] }) });
  await f.post(`/api/tickets/${f.ticket.id}/guidance`, {});
  await f.until(() => f.get(f.ticket.id).guidance?.status === 'failed');
  const current = f.get(f.ticket.id);
  assert.match(current.guidance.error, /invalid ticket guidance/);
  assert.equal(current.revision, 1);
  assert.match(guidanceMarkup(current, { runs: [], tickets: [] }), /Try again/);
});

test('a second owner rejection holds the queued rework until the owner reads the guidance', async t => {
  const f = await fixture(t);
  await f.post('/api/queue/settings', { paused: true });
  const reject = async feedback => {
    const current = f.get(f.ticket.id);
    f.app.store.put('tickets', {
      ...current,
      status: 'review',
      phases: current.phases.map(p => ({ ...p, status: 'completed' }))
    });
    const ready = f.get(f.ticket.id);
    return f.post(`/api/tickets/${f.ticket.id}/review`, {
      decision: 'request_changes',
      feedback,
      revision: ready.revision,
      expectedUpdatedAt: ready.updatedAt
    });
  };
  await reject('Looks bad.');
  const job = f.app.store.all('queue').find(j => j.ticketId === f.ticket.id);
  assert.equal(job.status, 'queued');
  assert.equal(f.get(f.ticket.id).guidance, undefined);
  await reject('Still looks bad.');
  const held = f.app.store.get('queue', job.id);
  assert.equal(held.status, 'paused');
  assert.match(held.reason, /Paused for ticket guidance/);
  assert.ok(['requested', 'running', 'ready'].includes(f.get(f.ticket.id).guidance.status));
  await f.until(() => f.get(f.ticket.id).guidance?.status === 'ready');
});

test('on-screen acceptance that a configuration check or stand-in could satisfy is named, not triggered', async () => {
  const { indirectEvidence } = await import('../public/acceptance-evidence.js');
  const { troubleSignals, guidancePrompt } = await import('../lib/ticket-guidance.mjs');
  const { isTroubled } = await import('../lib/server/guidance.mjs');
  const { guidanceMarkup } = await import('../public/ticket-guidance.js');
  const ticket = {
    id: 't',
    title: 'Stop the Keychain prompt',
    status: 'review',
    revision: 1,
    requirements: 'Sign the app so the Keychain prompt stops.',
    acceptance:
      'AC1: The Keychain access prompt no longer appears; `codesign -d -r-` shows the designated requirement.\nAC2: Unit tests pass.\nAC3: Notifications render real emails in a screenshot of the running app, and not with the old build (negative control).',
    phases: [{ id: 'p', name: 'Build', status: 'completed' }],
    reviews: []
  };
  assert.deepEqual(
    indirectEvidence(ticket).map(g => [g.label, g.visible, g.indirect]),
    [['AC1', 'prompt', 'codesign']]
  );
  const signals = troubleSignals(ticket, []);
  assert.deepEqual(
    signals.map(s => s.kind),
    ['indirect_os_evidence']
  );
  assert.match(signals[0].text, /AC1 is about something you see on screen/);
  assert.match(signals[0].text, /negative control/);
  assert.equal(isTroubled(signals), false, 'a hint, never an automatic AI call');
  assert.match(guidancePrompt({ ticket, project: { name: 'P' }, runs: [], signals }), /negative control/);
  const notice = guidanceMarkup(ticket, {});
  assert.match(notice, /Check how this will be verified/);
  assert.match(notice, /data-action="guidance-ask"/);
  assert.equal(guidanceMarkup({ ...ticket, acceptance: 'AC1: Unit tests pass.' }, {}), '');
  assert.equal(guidanceMarkup({ ...ticket, status: 'done' }, {}), '');
});

test('acceptance that expects an exact value nobody has observed is named, not triggered', async () => {
  const { exactValuesIn, unobservedValues, observedText } = await import('../public/acceptance-evidence.js');
  const { troubleSignals, guidancePrompt } = await import('../lib/ticket-guidance.mjs');
  const { isTroubled } = await import('../lib/server/guidance.mjs');
  const { guidanceMarkup } = await import('../public/ticket-guidance.js');
  assert.deepEqual(exactValuesIn('AC2: Reading the item fails with errSecInteractionNotAllowed (-25308).'), [
    'errSecInteractionNotAllowed',
    '-25308'
  ]);
  assert.deepEqual(exactValuesIn('Opening a missing file throws ENOENT; the CLI exits with code 2.'), ['ENOENT', '2']);
  assert.deepEqual(exactValuesIn('The request is rejected with ERR_INVALID_TOKEN and HTTP status 401.'), [
    'ERR_INVALID_TOKEN',
    '401'
  ]);
  assert.deepEqual(exactValuesIn('The script exits with code 0.'), [], 'success code 0 is a property');
  assert.deepEqual(exactValuesIn('Search returns results within 200 ms for 5-10 terms.'), [], 'budgets are not codes');
  assert.deepEqual(exactValuesIn('Set PEYTON_DATA_DIR to -25308.'), [], 'only failure-type criteria');
  assert.deepEqual(exactValuesIn('Reads fail without prompting.'), []);

  const ticket = {
    id: 't',
    title: 'Keychain reads without prompting',
    status: 'review',
    revision: 1,
    requirements: 'Reads must fail with errSecInteractionNotAllowed when interaction is off.',
    acceptance:
      'AC1: The test item is created in a throwaway keychain.\nAC2: Reading it with interaction disabled fails with errSecInteractionNotAllowed.\nAC3: Unit tests pass.',
    phases: [{ id: 'p', name: 'Build', status: 'completed' }],
    reviews: []
  };
  // The requirements say the same value, but requirements are not an observation.
  assert.deepEqual(
    unobservedValues(ticket, observedText(ticket, [])).map(p => [p.label, p.values]),
    [['AC2', ['errSecInteractionNotAllowed']]]
  );
  const signals = troubleSignals(ticket, []);
  assert.deepEqual(
    signals.map(s => s.kind),
    ['unobserved_exact_value']
  );
  assert.match(signals[0].text, /AC2 expects an exact value \(“errSecInteractionNotAllowed”\)/);
  assert.match(signals[0].text, /State the property instead/);
  assert.equal(isTroubled(signals), false, 'a hint, never an automatic AI call');
  assert.match(guidancePrompt({ ticket, project: { name: 'P' }, runs: [], signals }), /property-style criterion/);
  const notice = guidanceMarkup(ticket, { runs: [] });
  assert.match(notice, /Check how this will be verified/);
  assert.match(notice, /errSecInteractionNotAllowed/);
  assert.match(notice, /data-action="guidance-ask"/);

  // Once a run on this ticket shows the value, it is backed; another ticket's run does not count.
  const seen = {
    id: 'r',
    ticketId: 't',
    type: 'review',
    review: { criteria: [{ id: 'AC2', status: 'met', evidence: 'security returned errSecInteractionNotAllowed' }] }
  };
  assert.deepEqual(troubleSignals(ticket, [seen]), []);
  assert.equal(guidanceMarkup(ticket, { runs: [seen] }), '');
  assert.equal(guidanceMarkup(ticket, { runs: [{ ...seen, ticketId: 'other' }] }).includes('exact value'), true);
  // An owner note counts as an observation too.
  assert.equal(
    guidanceMarkup({ ...ticket, notes: [{ text: 'I saw errSecInteractionNotAllowed in Console.' }] }, { runs: [] }),
    ''
  );
  assert.equal(guidanceMarkup({ ...ticket, status: 'done' }, { runs: [] }), '');
});

test('automatic guidance is charged to its stopped mission including cached input and stays subscription-only', async t => {
  const f = await fixture(t, { deepseek: true });
  const project = { ...f.project, autonomy: 'L4' },
    startedAt = new Date().toISOString();
  const store = f.app.store;
  store.put('projects', project);
  const key = 'autopilot:' + project.id;
  store.put('local_settings', {
    id: key,
    projectId: project.id,
    level: 'L4',
    status: 'stopped',
    offlineRecovery: true,
    runId: 'local',
    startedAt,
    ticketIds: [f.ticket.id],
    limits: { ticketTokens: 500000, maxTokens: 500000, maxMinutes: 20, localWorkers: true, subscriptionOnly: true },
    report: { tokens: 58467 }
  });
  store.put('runs', {
    id: 'worker',
    type: 'execute',
    projectId: project.id,
    ticketId: f.ticket.id,
    revision: f.ticket.revision,
    missionId: 'local',
    startedAt,
    status: 'succeeded',
    usage: { inputTokens: 57040, outputTokens: 1427 }
  });
  f.rejectTwice();
  await f.until(() => f.get(f.ticket.id).guidance?.status === 'ready');
  const run = store.get('runs', f.get(f.ticket.id).guidance.runId),
    result = store.get('local_settings', key);
  assert.equal(run.provider, 'codex');
  assert.equal(run.missionId, 'local');
  assert.equal(run.tokenAllowance, 48000);
  assert.equal(result.status, 'stopped');
  assert.equal(result.report.tokens, 80458);
  assert.equal(result.report.guidanceTokens, 21991);
  assert.equal(result.report.tickets[0].tokens, 80458);
  assert.equal(result.report.usage.cached, 18000);
});
