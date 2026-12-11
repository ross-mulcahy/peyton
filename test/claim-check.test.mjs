import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createApp } from '../server.mjs';
import { checkClaims, normalizeEvidence, recordActivity } from '../lib/claim-check.mjs';
import { validateResult, executionSchema } from '../lib/workers.mjs';

const done = (evidence, patch = {}) => ({
  outcome: 'completed',
  summary: 'Synthetic change made.',
  deliverables: [],
  questions: [],
  permissionRequest: null,
  blocker: null,
  evidence,
  ...patch
});
const ledgerOf = (...events) => events.reduce(recordActivity, null);

test('evidence is part of the strict execution schema and optional for older adapters', () => {
  assert.ok(executionSchema.required.includes('evidence'));
  assert.deepEqual(
    validateResult({ outcome: 'completed', summary: 'x', deliverables: [], questions: [] }, 'execute').evidence,
    { criteria: [], commandsRun: [], filesChanged: [] }
  );
  assert.throws(() =>
    validateResult(
      done({ criteria: [{ id: 'AC1', status: 'maybe', evidence: '' }], commandsRun: [], filesChanged: [] }),
      'execute'
    )
  );
  assert.throws(() => normalizeEvidence({ commandsRun: [{ command: 'npm test', exitCode: '0' }] }));
});

test('claimed commands must match the recorded command log, including exit codes', () => {
  const ledger = ledgerOf(
    { type: 'command_execution', text: "/bin/zsh -lc 'npm test'", exitCode: 1 },
    { type: 'command_execution', text: 'bash -lc "npm run lint"', exitCode: 0 },
    { type: 'command_execution', text: 'npm run build', status: 'in_progress' }
  );
  const ok = checkClaims({
    result: done({
      criteria: [],
      commandsRun: [
        { command: 'npm run lint', exitCode: 0 },
        { command: 'npm test', exitCode: 1 }
      ],
      filesChanged: []
    }),
    ledger,
    provider: 'codex',
    allowEdits: true
  });
  assert.equal(ok.passed, true);
  const lied = checkClaims({
    result: done({
      criteria: [],
      commandsRun: [
        { command: 'npm test', exitCode: 0 },
        { command: 'npm run build', exitCode: 0 }
      ],
      filesChanged: []
    }),
    ledger,
    provider: 'codex',
    allowEdits: true
  });
  assert.equal(lied.passed, false);
  assert.match(lied.failures.join(' '), /exited 0, but Peyton recorded exit 1/);
  assert.match(lied.failures.join(' '), /npm run build.*no such command/);
});

test('completion with an unmet criterion and impossible claims fail; unseen files only warn', () => {
  const unmet = checkClaims({
    result: done({
      criteria: [
        { id: 'AC1', status: 'met', evidence: 't' },
        { id: 'AC2', status: 'not_met', evidence: 'no' }
      ],
      commandsRun: [],
      filesChanged: []
    }),
    ledger: null,
    provider: 'codex',
    allowEdits: true
  });
  assert.match(unmet.failures[0], /AC2/);
  assert.equal(
    checkClaims({
      result: done({ criteria: [], commandsRun: [{ command: 'npm test', exitCode: 0 }], filesChanged: [] }),
      provider: 'deepseek',
      allowEdits: false
    }).passed,
    false
  );
  assert.equal(
    checkClaims({
      result: done({ criteria: [], commandsRun: [], filesChanged: ['src/a.js'] }),
      provider: 'codex',
      allowEdits: false
    }).passed,
    false
  );
  const files = checkClaims({
    result: done({ criteria: [], commandsRun: [], filesChanged: ['src/a.js', './src/b.js', 'src/c.js'] }),
    ledger: ledgerOf({ type: 'file_change', changes: [{ path: 'src/a.js' }] }),
    artifacts: [{ kind: 'diff', path: 'src/b.js' }],
    provider: 'codex',
    allowEdits: true
  });
  assert.equal(files.passed, true);
  assert.equal(files.warnings.length, 1);
  assert.match(files.warnings[0], /src\/c\.js/);
});

async function fixture(t, { worker, checks }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'peyton-claims-')));
  await writeFile(join(root, 'app.js'), 'export const value = 1;\n');
  let workerCalls = 0,
    checkCalls = 0;
  const prompts = [];
  const app = createApp({
    dataDir: root + '-data',
    connectionOptions: { env: {} },
    checkCodex: async () => ({ available: true }),
    workers: {
      codex: async input => {
        workerCalls++;
        prompts.push(input.prompt);
        return worker(input, workerCalls);
      }
    },
    verificationOptions: {
      commandImpl: async () => {
        checkCalls++;
        return checks(checkCalls);
      }
    }
  });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
    await rm(root + '-data', { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`,
    token = (await (await fetch(base + '/api/state')).json()).csrf;
  const post = async (path, body) => {
    const r = await fetch(base + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Peyton-Token': token },
      body: JSON.stringify(body)
    });
    const data = await r.json();
    assert.equal(r.status, 200, JSON.stringify(data));
    return data;
  };
  const project = await post('/api/projects', {
    name: 'Claim fixture',
    workspace: 'personal',
    path: root,
    folderAccess: 'read-write',
    testProfile: {
      version: 1,
      commands: [{ name: 'unit tests', kind: 'test', argv: ['/usr/bin/true'] }],
      sources: ['app.js']
    }
  });
  const ticket = await post('/api/tickets', {
    projectId: project.id,
    title: 'Synthetic change',
    requirements: 'Change the value.',
    acceptance: 'AC1: value is 2.',
    provider: 'codex',
    phases: ['Build']
  });
  const until = async fn => {
    for (let i = 0; i < 600; i++) {
      if (fn()) return;
      await new Promise(r => setTimeout(r, 10));
    }
    throw Error('Timed out');
  };
  return {
    app,
    root,
    post,
    ticket,
    until,
    prompts,
    get workerCalls() {
      return workerCalls;
    },
    get checkCalls() {
      return checkCalls;
    }
  };
}
const pass = { passed: true, exitCode: 0, log: 'ok', error: '' };
const failing = { passed: false, exitCode: 1, log: 'AssertionError: expected 2, got 1', error: '' };
const honest = ({ onEvent }) => {
  onEvent({ type: 'command_execution', text: 'npm test', exitCode: 0, status: 'completed' });
  return done({
    criteria: [{ id: 'AC1', status: 'met', evidence: 'unit test' }],
    commandsRun: [{ command: 'npm test', exitCode: 0 }],
    filesChanged: []
  });
};

test('a reported Build completes only after Peyton reruns the project checks itself', async t => {
  const f = await fixture(t, { worker: honest, checks: () => pass });
  const job = await f.post('/api/queue', { ticketId: f.ticket.id, mode: 'one' });
  await f.until(() => f.app.store.get('queue', job.id).status === 'completed');
  const ticket = f.app.store.get('tickets', f.ticket.id),
    runs = f.app.store.all('runs');
  assert.deepEqual(
    runs.map(r => r.type),
    ['execute', 'verification']
  );
  assert.equal(runs[0].claimCheck.passed, true);
  assert.ok(runs[1].postBuild);
  assert.equal(ticket.phases[0].status, 'completed');
  assert.equal(ticket.phases[0].checksPending, undefined);
  assert.match(ticket.phases[0].evidence, /Peyton's own checks passed/);
  assert.equal(ticket.status, 'review');
  assert.match(f.prompts[0], /Peyton compares these with its own record/);
});

test('failed checks go back to the worker with their output, then pause after two fix attempts', async t => {
  const f = await fixture(t, { worker: honest, checks: n => (n === 2 ? pass : failing) });
  const job = await f.post('/api/queue', { ticketId: f.ticket.id, mode: 'continue' });
  await f.until(() => f.app.store.get('queue', job.id).status === 'completed');
  assert.equal(f.workerCalls, 2);
  assert.equal(f.checkCalls, 2);
  assert.match(f.prompts[1], /expected 2, got 1/);
  assert.equal(f.app.store.get('tickets', f.ticket.id).phases[0].status, 'completed');

  const g = await fixture(t, { worker: honest, checks: () => failing });
  const stuck = await g.post('/api/queue', { ticketId: g.ticket.id, mode: 'continue' });
  await g.until(() => g.app.store.get('queue', stuck.id).status === 'paused');
  // Running out of fix attempts asks for ticket guidance: one read-only diagnosis call, never another Build.
  // Wait for it to settle so the count does not depend on timing.
  await g.until(
    () =>
      !['requested', 'running'].includes(g.app.store.get('tickets', g.ticket.id).guidance?.status) &&
      !g.app.store.all('runs').some(r => r.status === 'running')
  );
  const runs = g.app.store.all('runs').map(r => r.type);
  assert.equal(runs.filter(type => type === 'execute').length, 3, 'no Build after the pause');
  assert.equal(runs.filter(type => type === 'guidance').length, 1);
  assert.equal(g.workerCalls, 4, 'three Builds and one guidance diagnosis');
  assert.equal(g.checkCalls, 3);
  const ticket = g.app.store.get('tickets', g.ticket.id);
  assert.equal(ticket.phases[0].status, 'pending');
  assert.equal(ticket.condition, 'checks_failed');
  assert.match(g.app.store.get('queue', stuck.id).reason, /failed 3 times/);
});

test('a worker whose claims contradict the recorded activity fails and the phase stays pending', async t => {
  const f = await fixture(t, {
    worker: () =>
      done({
        criteria: [{ id: 'AC1', status: 'met', evidence: 'tests pass' }],
        commandsRun: [{ command: 'npm test', exitCode: 0 }],
        filesChanged: []
      }),
    checks: () => pass
  });
  const job = await f.post('/api/queue', { ticketId: f.ticket.id, mode: 'continue' });
  await f.until(() => f.app.store.get('queue', job.id).status === 'paused');
  const run = f.app.store.all('runs')[0],
    ticket = f.app.store.get('tickets', f.ticket.id);
  assert.equal(run.status, 'failed');
  assert.match(run.error, /Claim check failed/);
  assert.equal(run.claimCheck.passed, false);
  assert.ok(run.rejectedResult);
  assert.equal(ticket.phases[0].status, 'pending');
  assert.equal(f.checkCalls, 0);
});

test('projects can opt out of post-build checks; Build then completes on the worker report as before', async t => {
  const f = await fixture(t, { worker: honest, checks: () => pass });
  const project = f.app.store.get('projects', f.ticket.projectId);
  f.app.store.put('projects', { ...project, testProfile: { ...project.testProfile, checkAfterBuild: false } });
  const job = await f.post('/api/queue', { ticketId: f.ticket.id, mode: 'continue' });
  await f.until(() => f.app.store.get('queue', job.id).status === 'completed');
  assert.equal(f.checkCalls, 0);
  assert.equal(f.app.store.get('tickets', f.ticket.id).phases[0].status, 'completed');
});

test('shell-wrapped, escaped commands match the command the worker reports', async () => {
  const { checkClaims, recordActivity, commandText } = await import('../lib/claim-check.mjs');
  const inner = `node --input-type=module -e 'import assert from "node:assert/strict"; assert.equal(1, 1)'`;
  const recorded = `/bin/zsh -lc "node --input-type=module -e 'import assert from \\"node:assert/strict\\"; assert.equal(1, 1)'"`;
  assert.equal(commandText(recorded), commandText(inner));
  const ledger = recordActivity(null, { type: 'command_execution', text: recorded, exitCode: 0 });
  const result = {
    outcome: 'completed',
    evidence: { criteria: [], commandsRun: [{ command: inner, exitCode: 0 }], filesChanged: [] }
  };
  assert.equal(checkClaims({ result, ledger, provider: 'codex', allowEdits: true }).passed, true);
  const long = 'node -e ' + "'" + 'x'.repeat(2500) + "'";
  const cut = recordActivity(null, { type: 'command_execution', text: `/bin/zsh -lc "${long}"`, exitCode: 0 });
  const longResult = { ...result, evidence: { ...result.evidence, commandsRun: [{ command: long, exitCode: 0 }] } };
  assert.equal(checkClaims({ result: longResult, ledger: cut, provider: 'codex', allowEdits: true }).passed, true);
  const paraphrase = {
    ...result,
    evidence: { ...result.evidence, commandsRun: [{ command: 'node (inline check)', exitCode: 0 }] }
  };
  assert.equal(checkClaims({ result: paraphrase, ledger, provider: 'codex', allowEdits: true }).passed, false);
});

test('backslashes inside the command survive; only the shell wrapper quoting is undone', async () => {
  const { commandText } = await import('../lib/claim-check.mjs');
  const claim = String.raw`node -e 'console.log(["\tada king\nlovelace\r\n", "al"])'`;
  const recorded = String.raw`/bin/zsh -lc "node -e 'console.log([\"\\tada king\\nlovelace\\r\\n\", \"al\"])'"`;
  assert.equal(commandText(recorded), commandText(claim));
  assert.match(commandText(claim), /\\n/);
  assert.equal(commandText(String.raw`/bin/zsh -lc 'echo '\''hi'\'' $HOME'`), commandText(`echo 'hi' $HOME`));
  const heredoc = "node <<'NODE'\nconsole.log(`$" + '{1}\\n`)\nNODE';
  const wrapped = '/bin/zsh -lc "' + heredoc.replace(/([\\"$`])/g, '\\$1') + '"';
  assert.equal(commandText(wrapped), commandText(heredoc));
});

test('a long inline check script is kept by its start, not rejected', async () => {
  const { normalizeEvidence, checkClaims, recordActivity } = await import('../lib/claim-check.mjs');
  const script = "node -e '" + 'const wrong = [8, 10, 200]; '.repeat(120) + "'";
  const evidence = normalizeEvidence({
    criteria: [],
    commandsRun: [{ command: script, exitCode: 0 }],
    filesChanged: []
  });
  assert.equal(evidence.commandsRun[0].command.length, 2000);
  assert.equal(evidence.commandsRun[0].truncated, true);
  const ledger = recordActivity(null, { type: 'command_execution', text: `/bin/zsh -lc "${script}"`, exitCode: 0 });
  const result = { outcome: 'completed', evidence };
  assert.equal(checkClaims({ result, ledger, provider: 'codex', allowEdits: true }).passed, true);
  const other = recordActivity(null, { type: 'command_execution', text: '/bin/zsh -lc "node --test"', exitCode: 0 });
  assert.equal(checkClaims({ result, ledger: other, provider: 'codex', allowEdits: true }).passed, false);
});

test("a run keeps the provider's resumable session id", async t => {
  const f = await fixture(t, {
    worker: args => {
      args.onEvent({ type: 'session', text: 'thread-123' });
      args.onEvent({ type: 'session', text: 'thread-ignored' });
      return honest(args);
    },
    checks: () => pass
  });
  const job = await f.post('/api/queue', { ticketId: f.ticket.id, mode: 'one' });
  await f.until(() => f.app.store.get('queue', job.id).status === 'completed');
  const run = f.app.store.all('runs').find(r => r.type === 'execute');
  assert.deepEqual(run.providerSession, { provider: 'codex', id: 'thread-123' });
});

test("zsh's '\"'...'\"' quoting of embedded single quotes reads back as the command that ran", async () => {
  const { checkClaims, recordActivity, commandText, firstShellWord } = await import('../lib/claim-check.mjs');
  // As Codex recorded it on a real run: the -lc argument is '...' "..." '...' joined into one word.
  const recorded = String.raw`/bin/zsh -lc 'scratch=$(mktemp -d) && printf '"'%s\\n' \""'$scratch" > out.txt'`;
  const claim = String.raw`scratch=$(mktemp -d) && printf '%s\n' "$scratch" > out.txt`;
  assert.equal(firstShellWord(recorded.slice('/bin/zsh -lc '.length)), claim);
  assert.equal(commandText(recorded), commandText(claim));
  const ledger = recordActivity(null, { type: 'command_execution', text: recorded, exitCode: 0 });
  const result = {
    outcome: 'completed',
    evidence: { criteria: [], commandsRun: [{ command: claim, exitCode: 0 }], filesChanged: [] }
  };
  assert.equal(checkClaims({ result, ledger, provider: 'codex', allowEdits: true }).passed, true);
  // A different command still fails.
  const other = { ...result, evidence: { ...result.evidence, commandsRun: [{ command: 'rm -rf out', exitCode: 0 }] } };
  assert.equal(checkClaims({ result: other, ledger, provider: 'codex', allowEdits: true }).passed, false);
  // Bare words, double-quote line continuations and unbalanced quotes.
  assert.equal(firstShellWord(String.raw`a\ b"c\"d"'e' rest`), 'a bc"de');
  assert.equal(firstShellWord("'unterminated"), null);
});

test('a failed command claim keeps the full claim and the nearest recorded commands for diagnosis', async () => {
  const { checkClaims, recordActivity } = await import('../lib/claim-check.mjs');
  const script = "node <<'NODE'\n" + 'console.log("step");\n'.repeat(40) + 'NODE';
  const ledger = recordActivity(null, {
    type: 'command_execution',
    text: `/bin/zsh -lc "node <<'NODE'\nconsole.log(\\"other\\");\nNODE"`,
    exitCode: 0
  });
  const check = checkClaims({
    result: {
      outcome: 'completed',
      evidence: { criteria: [], commandsRun: [{ command: script, exitCode: 0 }], filesChanged: [] }
    },
    ledger,
    provider: 'codex',
    allowEdits: true
  });
  assert.equal(check.passed, false);
  assert.equal(check.mismatches[0].claimed, script);
  assert.equal(check.mismatches[0].closest.length, 1);
  assert.match(check.mismatches[0].closest[0].compared, /console\.log\(other\)/);
});

test('more than 60 reported commands: the first 60 are checked and the rest become a warning, not a lost Build', () => {
  const commandsRun = Array.from({ length: 75 }, (_, i) => ({ command: `echo ${i}`, exitCode: 0 }));
  const evidence = normalizeEvidence({ criteria: [], commandsRun, filesChanged: [] });
  assert.equal(evidence.commandsRun.length, 60);
  assert.equal(evidence.omittedCommands, 15);
  let ledger = null;
  for (const c of commandsRun.slice(0, 60))
    ledger = recordActivity(ledger, { type: 'command_execution', text: c.command, exitCode: 0 });
  const check = checkClaims({
    result: { outcome: 'completed', evidence },
    ledger,
    provider: 'codex',
    allowEdits: true
  });
  assert.equal(check.passed, true);
  assert.match(
    check.warnings.join(' '),
    /reported 75 commands; Peyton checked the first 60 and did not check the other 15/
  );
  assert.throws(() => normalizeEvidence({ commandsRun: 'npm test' }), /invalid command list/);
});
