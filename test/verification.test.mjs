import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { testProfile, runVerification, confined, nativeSmokeError } from '../lib/verification.mjs';
import { createApp } from '../server.mjs';
import { validateBackup } from '../lib/backups.mjs';
const profile = {
  version: 1,
  autoVerify: true,
  completePhaseOnPass: true,
  sources: ['source.txt'],
  commands: [{ name: 'Unit checks', kind: 'test', argv: ['/usr/bin/true'] }]
};
async function directory(t, cleanup = true) {
  const root = await mkdtemp(join(tmpdir(), 'peyton-checks-'));
  await writeFile(join(root, 'source.txt'), 'original');
  if (cleanup)
    t.after(() =>
      rm(root, { recursive: true, force: true }).then(() => rm(root + '-data', { recursive: true, force: true }))
    );
  return root;
}
test('test profiles validate paths, local browser targets, argument vectors and required checks', () => {
  assert.equal(testProfile(undefined), null);
  assert.equal(testProfile(profile).commands[0].timeoutSeconds, 60);
  for (const value of [
    { version: 1 },
    { ...profile, sources: ['../secret'] },
    { ...profile, targets: ['.env'] },
    { ...profile, commands: [{ name: 'x', kind: 'test', argv: 'sh -c bad' }] },
    { version: 1, browser: { url: 'https://example.com', steps: [{ action: 'visible', selector: 'body' }] } }
  ])
    assert.throws(() => testProfile(value));
});
test('reports record bounded logs, source identity and failures; no model is involved', async t => {
  const root = await directory(t),
    controller = new AbortController();
  let calls = 0;
  let result = await runVerification({
    project: { path: root, testProfile: profile },
    outputDirectory: join(root, 'artifacts'),
    signal: controller.signal,
    onEvent: () => {},
    commandImpl: async () => {
      calls++;
      return { passed: false, exitCode: 1, log: 'Assertion failed', error: '' };
    }
  });
  assert.equal(result.report.passed, false);
  assert.equal(calls, 1);
  assert.equal(result.artifacts.length, 2);
  assert.equal(result.report.coverage, 'command-tests');
  assert.ok(result.report.source.sha256);
  result = await runVerification({
    project: { path: root, testProfile: profile },
    outputDirectory: join(root, 'next'),
    signal: controller.signal,
    onEvent: () => {},
    commandImpl: async () => {
      await writeFile(join(root, 'source.txt'), 'changed mid-check');
      return { passed: true, exitCode: 0, log: 'pass', error: '' };
    }
  });
  assert.equal(result.report.passed, false);
  assert.match(result.report.checks.at(-1).error, /Source files changed/);
});
test('test file confinement rejects symlinks and stale native report claims', async t => {
  const root = await directory(t);
  await symlink('/etc/hosts', join(root, 'outside'));
  await assert.rejects(confined(root, 'outside'));
  const result = await runVerification({
    project: { path: root, testProfile: { version: 1, native: { executable: 'source.txt' } } },
    outputDirectory: join(root, 'artifacts'),
    signal: new AbortController().signal,
    onEvent: () => {},
    commandImpl: async () => ({ passed: true, exitCode: 0, log: 'I passed', error: '' })
  });
  assert.equal(result.report.passed, false);
  assert.match(result.report.checks[0].error, /without writing a fresh report\.json/);
  assert.ok(result.report.limitations.length);
});
async function fixture(
  t,
  complete = true,
  commandImpl = async () => ({ passed: true, exitCode: 0, log: 'Checks passed', error: '' }),
  worker = null
) {
  const root = await directory(t, false);
  let modelCalls = 0;
  const app = createApp({
    dataDir: root + '-data',
    connectionOptions: { env: {} },
    checkCodex: async () => ({ available: Boolean(worker) }),
    workers: {
      codex: async args => {
        modelCalls++;
        if (worker) return worker(args);
        throw Error('No AI expected');
      }
    },
    verificationOptions: { commandImpl }
  });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true }).then(() => rm(root + '-data', { recursive: true, force: true }));
  });
  const base = `http://127.0.0.1:${app.server.address().port}`,
    { csrf } = await (await fetch(base + '/api/state')).json();
  const req = async (path, body, method = 'POST') => {
    const r = await fetch(base + path, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json', 'X-Peyton-Token': csrf },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    return { status: r.status, data: await r.json() };
  };
  const p = (
    await req('/api/projects', {
      name: 'Verification fixture',
      workspace: 'work',
      path: root,
      folderAccess: 'read-write',
      testProfile: { ...profile, completePhaseOnPass: complete }
    })
  ).data;
  app.store.put('workspace_policies', {
    ...app.store.get('workspace_policies', 'work'),
    providers: worker ? ['codex'] : []
  });
  const ticket = (
    await req('/api/tickets', {
      projectId: p.id,
      title: 'Verify fixture',
      requirements: 'Check supplied work',
      acceptance: 'Local assertions pass',
      ...(worker ? { provider: 'codex' } : {}),
      phases: ['Verify']
    })
  ).data;
  const wait = async id => {
    for (let i = 0; i < 200; i++) {
      const run = app.store.get('runs', id);
      if (run.status !== 'running') return run;
      await new Promise(r => setTimeout(r, 10));
    }
    throw Error('Timeout');
  };
  return { app, req, p, ticket, wait, modelCalls: () => modelCalls };
}
test('local verification completes an opted-in Verify phase without provider permission or AI and preserves evidence in backups', async t => {
  const f = await fixture(t);
  const started = await f.req('/api/runs', { type: 'verification', ticketId: f.ticket.id });
  assert.equal(started.status, 200);
  const run = await f.wait(started.data.id);
  assert.equal(run.status, 'succeeded');
  assert.equal(run.provider, 'local');
  assert.equal(f.modelCalls(), 0);
  assert.equal(f.app.store.get('tickets', f.ticket.id).status, 'review');
  assert.equal(run.artifacts.length, 2);
  const response = await f.req(`/api/runs/${run.id}/artifacts/${run.artifacts[0].id}`, undefined, 'GET');
  assert.equal(response.status, 200);
  assert.match(response.data.text, /Checks passed/);
  const saved = await f.req('/api/backups', {});
  const backup = (await f.req(`/api/backups/${saved.data.id}/download`, undefined, 'GET')).data;
  assert.ok(validateBackup(backup));
  assert.equal(backup.data.runs[0].provider, 'local');
  const preview = await f.req('/api/backups/preview', { backup });
  assert.equal((await f.req('/api/backups/restore', { token: preview.data.token, confirm: true })).status, 200);
  assert.equal(f.app.store.get('runs', run.id).report.passed, true);
});
test('explicit one-phase mode pauses after local checks without claiming full verification', async t => {
  const f = await fixture(t, false);
  const started = await f.req('/api/queue', { ticketId: f.ticket.id, mode: 'one' });
  assert.equal(started.status, 200);
  for (let i = 0; i < 200 && f.app.store.get('queue', started.data.id).status !== 'paused'; i++)
    await new Promise(r => setTimeout(r, 10));
  assert.equal(f.app.store.get('queue', started.data.id).status, 'paused');
  assert.match(f.app.store.get('queue', started.data.id).reason, /One-phase mode/);
  assert.equal(f.app.store.all('runs').length, 1);
  assert.equal(f.app.store.get('tickets', f.ticket.id).phases[0].status, 'pending');
  assert.equal(f.modelCalls(), 0);
});
test('verification cancellation releases the slot; failures cannot complete phases', async t => {
  const f = await fixture(t, true, async (_, options) => {
    await new Promise(r => options.signal.addEventListener('abort', r, { once: true }));
    return { passed: false, exitCode: 1, log: 'cancelled', error: 'Cancelled' };
  });
  const started = await f.req('/api/runs', { type: 'verification', ticketId: f.ticket.id });
  await new Promise(r => setTimeout(r, 20));
  assert.equal((await f.req(`/api/runs/${started.data.id}/cancel`, {})).status, 200);
  const run = await f.wait(started.data.id);
  assert.equal(run.status, 'cancelled');
  assert.equal(f.app.store.get('tickets', f.ticket.id).phases[0].status, 'pending');
});
test('continuous mode automatically hands passing partial local checks to the assigned verifier', async t => {
  const f = await fixture(t, false, undefined, async () => ({
    outcome: 'completed',
    summary: 'Reviewed saved checks and acceptance.',
    deliverables: ['Acceptance review'],
    questions: []
  }));
  const started = await f.req('/api/queue', { ticketId: f.ticket.id });
  assert.equal(started.status, 200);
  assert.equal(started.data.mode, 'continue');
  for (let i = 0; i < 200 && f.app.store.get('queue', started.data.id).status !== 'completed'; i++)
    await new Promise(r => setTimeout(r, 10));
  assert.equal(f.app.store.get('queue', started.data.id).status, 'completed');
  assert.deepEqual(
    f.app.store.all('runs').map(r => r.type),
    ['verification', 'execute']
  );
  assert.equal(f.modelCalls(), 1);
  assert.equal(f.app.store.get('tickets', f.ticket.id).status, 'review');
});
test('resuming passing local checks hands evidence to the verifier, while changed files require fresh checks', async t => {
  let prompt = '';
  const f = await fixture(t, false, undefined, async args => {
    prompt = args.prompt;
    return {
      outcome: 'completed',
      summary: 'Reviewed saved local checks and remaining acceptance.',
      deliverables: ['Acceptance review'],
      questions: []
    };
  });
  f.app.store.put('workspace_policies', { ...f.app.store.get('workspace_policies', 'work'), providers: ['codex'] });
  const started = await f.req('/api/queue', { ticketId: f.ticket.id, mode: 'one' });
  const until = async predicate => {
    for (let i = 0; i < 200; i++) {
      if (predicate()) return;
      await new Promise(r => setTimeout(r, 10));
    }
    throw Error(
      'Queue timeout: ' +
        JSON.stringify({
          queue: f.app.store.all('queue'),
          runs: f.app.store.all('runs').map(r => ({ type: r.type, error: r.error, status: r.status }))
        })
    );
  };
  await until(() => f.app.store.get('queue', started.data.id).status === 'paused');
  await writeFile(join(f.p.path, 'source.txt'), 'Changed after verification');
  await f.req(`/api/queue/${started.data.id}/resume`, {});
  await until(
    () => f.app.store.all('runs').length === 2 && f.app.store.get('queue', started.data.id).status === 'paused'
  );
  assert.deepEqual(
    f.app.store.all('runs').map(r => r.type),
    ['verification', 'verification']
  );
  await f.req(`/api/queue/${started.data.id}/resume`, {});
  await until(() => f.app.store.get('queue', started.data.id).status === 'completed');
  assert.deepEqual(
    f.app.store.all('runs').map(r => r.type),
    ['verification', 'verification', 'execute']
  );
  assert.equal(f.modelCalls(), 1);
  assert.match(prompt, /"coverage":"command-tests"/);
  assert.match(prompt, /Saved owner confirmations count for the checks they cover/);
  assert.equal(f.app.store.get('tickets', f.ticket.id).status, 'review');
});
test('a decision saved during local verification prevents automatic phase completion', async t => {
  let release, entered;
  const startedCommand = new Promise(r => (entered = r));
  const f = await fixture(t, true, async () => {
    entered();
    await new Promise(r => (release = r));
    return { passed: true, exitCode: 0, log: 'Passed', error: '' };
  });
  const started = await f.req('/api/runs', { type: 'verification', ticketId: f.ticket.id });
  await startedCommand;
  const note = await f.req(`/api/tickets/${f.ticket.id}/notes`, {
    text: 'Review this new requirement before closing verification.'
  });
  assert.equal(note.status, 200);
  release();
  const run = await f.wait(started.data.id);
  assert.equal(run.status, 'succeeded');
  assert.equal(f.app.store.get('tickets', f.ticket.id).phases[0].status, 'pending');
});

test('earlier command failure reports native and browser checks as not run', async t => {
  const root = await directory(t);
  let calls = 0;
  const result = await runVerification({
    project: {
      path: root,
      testProfile: {
        ...profile,
        native: { executable: 'source.txt' },
        browser: { webRoot: '.', steps: [{ action: 'visible', selector: 'body' }] }
      }
    },
    outputDirectory: join(root, 'artifacts'),
    signal: new AbortController().signal,
    onEvent: () => {},
    commandImpl: async () => {
      calls++;
      return { passed: false, exitCode: 1, log: 'Synthetic assertion failed', error: '' };
    }
  });
  assert.equal(calls, 1);
  assert.equal(result.report.coverage, 'command-tests');
  assert.ok(result.report.limitations.some(s => s.includes('Native smoke was not run')));
  assert.ok(result.report.limitations.some(s => s.includes('Browser interactions were not run')));
  assert.match(result.report.checks[0].error, /command-1.log/);
  assert.equal(
    result.report.checks.some(c => c.kind === 'native-smoke'),
    false
  );
});
test('native evidence retains exact-build report and bounded output-local screenshots, rejecting escapes', async t => {
  const root = await directory(t);
  await writeFile(join(root, 'outside.json'), 'Not an output artifact');
  const result = await runVerification({
    project: { path: root, testProfile: { version: 1, native: { executable: 'source.txt' } } },
    outputDirectory: join(root, 'artifacts'),
    signal: new AbortController().signal,
    onEvent: () => {},
    commandImpl: async (_argv, { output }) => {
      await writeFile(join(output, 'timezone.json'), 'Synthetic rendered values');
      await writeFile(join(output, 'timezone.png'), 'Synthetic image fixture');
      await symlink(join(root, 'outside.json'), join(output, 'escape.json'));
      await writeFile(
        join(output, 'report.json'),
        JSON.stringify({
          format: 'peyton-native-smoke',
          passed: true,
          build: '42',
          version: '1.2.3',
          coverage: 'Mounted view bindings; no host settings changed',
          checks: [{ name: 'Same window changed dates', passed: true }],
          attachments: [
            { file: 'timezone.json' },
            { file: 'timezone.png' },
            { file: '../outside.json' },
            { file: 'escape.json' }
          ]
        })
      );
      return { passed: true, exitCode: 0, log: 'Synthetic native evidence' };
    }
  });
  assert.equal(result.report.passed, true);
  assert.equal(result.report.checks[0].nativeBuild, '42');
  assert.match(result.report.checks[0].nativeCoverage, /no host settings/);
  assert.ok(result.artifacts.some(a => a.filename === 'native-report.json'));
  assert.ok(result.artifacts.some(a => a.filename === 'native-timezone.png'));
  assert.ok(result.artifacts.some(a => a.filename === 'native-timezone.json'));
  assert.ok(!result.artifacts.some(a => /outside|escape/.test(a.filename)));
  assert.equal(result.artifactWarnings.filter(w => /rejected/.test(w)).length, 2);
});
test('native smoke failure keeps the app’s own report message as the check error', async t => {
  const root = await directory(t);
  const result = await runVerification({
    project: { path: root, testProfile: { version: 1, native: { executable: 'source.txt' } } },
    outputDirectory: join(root, 'artifacts'),
    signal: new AbortController().signal,
    onEvent: () => {},
    commandImpl: async (_argv, { output }) => {
      await writeFile(
        join(output, 'report.json'),
        JSON.stringify({
          format: 'peyton-native-smoke',
          passed: false,
          message: 'Native smoke timed out at step 9',
          checks: [{ name: 'Inbox renders', passed: true }]
        })
      );
      return { passed: false, exitCode: 1, log: 'Synthetic native failure', error: '' };
    }
  });
  assert.equal(result.report.passed, false);
  const check = result.report.checks.find(c => c.kind === 'native-smoke');
  assert.equal(check.error, 'Native smoke failed: the app reported: Native smoke timed out at step 9');
  assert.doesNotMatch(check.error, /No valid fresh/);
});
test('native smoke error explains each failure shape', () => {
  const ok = { passed: true, exitCode: 0, error: '' };
  const failed = { passed: false, exitCode: 2, error: '' };
  assert.equal(nativeSmokeError(ok, { format: 'peyton-native-smoke' }, true), '');
  assert.equal(
    nativeSmokeError({ passed: false, exitCode: null, error: 'Timed out' }, { message: 'stuck at step 4' }, false),
    'Timed out; the app reported: stuck at step 4'
  );
  assert.match(nativeSmokeError(failed, undefined, false), /exited with code 2 without writing a fresh report\.json/);
  assert.match(nativeSmokeError(ok, undefined, false), /without writing a fresh report\.json/);
  assert.match(nativeSmokeError(ok, { format: 'other' }, false), /not in the "peyton-native-smoke" format/);
  assert.equal(
    nativeSmokeError(
      failed,
      { format: 'peyton-native-smoke', passed: false, checks: [{ name: 'Sends mail', passed: false }] },
      false
    ),
    'Native smoke failed: the app’s check "Sends mail" failed'.replace('’', "'")
  );
  assert.match(nativeSmokeError(ok, { format: 'peyton-native-smoke', passed: true, checks: [] }, false), /no checks/);
  assert.match(
    nativeSmokeError(ok, { format: 'peyton-native-smoke', passed: false, checks: [] }, false),
    /without a message/
  );
  assert.equal(nativeSmokeError(ok, { message: 'x'.repeat(900) }, false).length < 560, true);
});
