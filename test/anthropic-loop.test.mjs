import test from 'node:test';
import assert from 'node:assert/strict';
import { runAnthropic } from '../lib/anthropic.mjs';
import { anthropicAllowance, createBilling, maxOutputTokens } from '../lib/billing.mjs';

const apiKey = 'synthetic-claude-test-key';
const model = 'claude-workshop-1';
const usage = { input_tokens: 82, cache_creation_input_tokens: 2, cache_read_input_tokens: 16, output_tokens: 45 };
const command = 'node --test';
const path = 'lib/editor.js';
const claim = { command, exitCode: 0 };
const completed = {
  outcome: 'completed',
  summary: 'Fixed the calculation.',
  deliverables: ['A corrected editor.'],
  questions: [],
  evidence: {
    criteria: [{ id: 'AC1', status: 'met', evidence: 'Regression test passed.' }],
    filesChanged: [path],
    commandsRun: [claim]
  }
};
const answer = (value = completed) => ({
  content: [{ type: 'text', text: JSON.stringify(value) }],
  stop_reason: 'end_turn',
  usage
});
const call = (id, name, input = {}) => ({ type: 'tool_use', id, name, input });
const ask = (...content) => ({ content, stop_reason: 'tool_use', usage });
const edit = call('edit', 'write_file', { path, content: 'export const version = 2;' });
const check = call('check', 'run_tests', { runtime: 'node' });
const definitions = ['read_file', 'write_file', 'run_tests'].map(name => ({
  name,
  input_schema: { type: 'object', properties: {} }
}));
const billing = {
  toolLoop: true,
  maxRequests: anthropicAllowance.maxRequests,
  inputTokenAllowance: anthropicAllowance.inputTokens,
  maxOutputTokens: anthropicAllowance.outputTokens,
  accountedUsd: 2,
  reservationUsd: 2,
  uncertain: true,
  rate: { inputUsd: 1, cacheInputUsd: 0.1, outputUsd: 10 }
};
function fixture(replies, limits = {}, checks = [0]) {
  const steps = [],
    events = [],
    requests = [],
    controller = new AbortController();
  const request = {
    run: { type: 'execute', provider: 'anthropic', allowEdits: true, billing: { ...billing, ...limits } },
    credentials: { enabled: true, model, apiKey },
    prompt: 'Fix the editor using the staged files.',
    directory: '/project',
    dataDir: '/private',
    signal: controller.signal,
    onEvent: e => events.push(e)
  };
  const factory = async ({ directory, dataDir, onEvent, signal }) => {
    assert.equal(directory, request.directory);
    assert.equal(dataDir, request.dataDir);
    assert.equal(signal, controller.signal);
    steps.push('create');
    let modified = false,
      verified = false;
    return {
      tools: definitions,
      changes: () => (modified ? [path] : []),
      verified: () => verified,
      passingCommands: () => (verified ? [command] : []),
      async invoke(name, input) {
        steps.push(name);
        if (name === 'write_file') {
          modified = true;
          verified = false;
          return 'staged';
        }
        if (name === 'read_file') return 'original source';
        const exitCode = checks.shift();
        verified = exitCode === 0;
        onEvent({ type: 'command_execution', text: command, exitCode, status: 'completed' });
        return JSON.stringify({ command, exitCode, log: verified ? 'green' : 'one failing test' });
      },
      async publish() {
        steps.push('publish');
      },
      async close() {
        steps.push('close');
      }
    };
  };
  const send = async (url, options) => {
    requests.push({ url, ...options, body: JSON.parse(options.body) });
    const reply = replies.shift();
    if (typeof reply === 'function') return reply(controller);
    return Response.json(reply);
  };
  return {
    steps,
    events,
    requests,
    request,
    controller,
    run: () => runAnthropic(request, send, factory),
    billed: () => createBilling({}).finish({ ...request.run, events })
  };
}

test('the Messages loop pairs every client tool ID, uses a failed check to repair and publishes once', async () => {
  const text = { type: 'text', text: 'I will inspect the editor.' };
  const first = ask(text, call('read', 'read_file', { path }), edit, check);
  const second = ask({ ...edit, id: 'fix' }, { ...check, id: 'verify' });
  const f = fixture([first, second, answer()], {}, [1, 0]);
  assert.deepEqual(await f.run(), completed);
  assert.deepEqual(f.steps, [
    'create',
    'read_file',
    'write_file',
    'run_tests',
    'write_file',
    'run_tests',
    'publish',
    'close'
  ]);
  assert.equal(f.requests.length, 3);
  for (const { url, method, signal, redirect, headers, body } of f.requests) {
    assert.equal(url, 'https://api.anthropic.com/v1/messages');
    assert.equal(method, 'POST');
    assert.equal(redirect, 'error');
    assert.equal(signal, f.controller.signal);
    assert.equal(headers['x-api-key'], apiKey);
    assert.equal(body.model, model);
    assert.equal(body.max_tokens, maxOutputTokens);
    assert.deepEqual(body.tools, definitions);
    assert.ok(!JSON.stringify(body).includes(apiKey));
  }
  const { messages } = f.requests.at(-1).body;
  assert.deepEqual(
    messages.map(m => m.role),
    ['user', 'assistant', 'user', 'assistant', 'user']
  );
  assert.deepEqual(messages[1].content, first.content);
  assert.deepEqual(messages[3].content, second.content);
  assert.deepEqual(
    messages[2].content.map(r => r.tool_use_id),
    ['read', 'edit', 'check']
  );
  assert.ok(messages[2].content.every(r => r.type === 'tool_result'));
  assert.equal(JSON.parse(messages[2].content[2].content).exitCode, 1);
  assert.equal(JSON.parse(messages[4].content[1].content).exitCode, 0);
  assert.deepEqual(
    f.events.filter(e => e.type === 'request').map(e => e.requestIndex),
    [1, 2, 3]
  );
  assert.equal(f.events.filter(e => e.type === 'usage').length, 1);
  assert.deepEqual(f.events.at(-1).usage, {
    input_tokens: 300,
    cached_input_tokens: 48,
    output_tokens: 135,
    requests: 3
  });
  assert.equal(f.billed().billing.accountedUsd, 0.001607);
  assert.ok(!JSON.stringify(f.events).includes('original source'));
});

test('Claude cannot use coding tools on read-only, unapproved, or out-of-range runs', async () => {
  for (const overrides of [
    { type: 'review' },
    { type: 'scope' },
    { allowEdits: false },
    { billing: null },
    ...[
      { toolLoop: false },
      { maxRequests: 0 },
      { maxRequests: 13 },
      { inputTokenAllowance: 500001 },
      { maxOutputTokens: 30001 }
    ].map(s => ({ billing: { ...billing, ...s } }))
  ]) {
    const f = fixture([ask(edit)]);
    Object.assign(f.request.run, overrides);
    await assert.rejects(f.run());
    assert.deepEqual(f.steps, []);
    assert.equal(f.requests.length, 0);
  }
});

test('every continuation fits its remaining request, output and serialized input allowances', async () => {
  const f = fixture([ask(edit, check), answer()], { maxRequests: 2, maxOutputTokens: 100 });
  await f.run();
  assert.deepEqual(
    f.requests.map(r => r.body.max_tokens),
    [100, 55]
  );
  const firstBound = Buffer.byteLength(JSON.stringify(f.requests[0].body)) + 4096;
  const unicode = fixture([ask(edit)], { inputTokenAllowance: firstBound + 2, maxOutputTokens: 100 });
  unicode.request.prompt += '猫';
  await assert.rejects(unicode.run(), /allowance/);
  assert.equal(unicode.requests.length, 0);
  for (const [limits, count] of [
    [{ maxRequests: 1 }, 1],
    [{ maxOutputTokens: 45 }, 1],
    [{ inputTokenAllowance: firstBound - 1, maxOutputTokens: 100 }, 0],
    [{ inputTokenAllowance: firstBound, maxOutputTokens: 100 }, 1]
  ]) {
    const trial = fixture([ask(edit, check), answer()], limits);
    await assert.rejects(trial.run(), /allowance/);
    assert.equal(trial.requests.length, count);
    assert.equal(trial.steps.at(-1), 'close');
    assert.ok(!trial.steps.includes('publish'));
    if (count) assert.equal(trial.billed().usage.inputTokens, 100);
  }
});

test('before any request, connection, cancellation, workspace and budget failures release the reservation', async () => {
  for (const fail of [
    f => {
      f.request.credentials = null;
    },
    f => {
      f.controller.abort();
    },
    f => {
      f.request.run.billing.inputTokenAllowance = 1;
    },
    f => {
      f.request.prompt += apiKey;
    },
    f => {
      f.run = () =>
        runAnthropic(
          f.request,
          async () => f.requests.push('unexpected'),
          async () => {
            throw Error('Project inaccessible');
          }
        );
    }
  ]) {
    const f = fixture([ask(edit)]);
    fail(f);
    await assert.rejects(f.run(), error => !error.message.includes(apiKey));
    assert.equal(f.requests.length, 0);
    assert.equal(f.events.length, 1);
    assert.deepEqual(f.events[0].usage, { requests: 0, input_tokens: 0, output_tokens: 0, cached_input_tokens: 0 });
    assert.ok(f.billed().billing.accountedUsd === 0);
    assert.equal(f.billed().billing.uncertain, false);
  }
});

test('a later lost reply, provider rejection or unusable receipt never retries or discounts the reservation', async () => {
  for (const next of [
    () => {
      throw Error(apiKey);
    },
    () => new Response(apiKey, { status: 429 }),
    () => new Response(apiKey, { status: 401 }),
    controller => {
      controller.abort();
      throw Error(apiKey);
    },
    () => new Response(apiKey),
    { ...answer(), usage: undefined },
    { ...answer(), usage: { ...usage, input_tokens: -1 } },
    { ...answer(), usage: { ...usage, cache_creation_input_tokens: 1.5 } },
    { ...answer(), usage: { ...usage, cache_read_input_tokens: Number.MAX_SAFE_INTEGER } },
    { ...answer(), usage: { ...usage, input_tokens: 500000 } },
    { ...answer(), usage: { ...usage, output_tokens: 0, cost: 0, requests: 0 } },
    { ...answer(), usage: { ...usage, output_tokens: 6001 } }
  ]) {
    const f = fixture([ask(edit, check), next, answer()]);
    await assert.rejects(f.run(), error => !error.message.includes(apiKey));
    assert.equal(f.requests.length, 2);
    assert.deepEqual(f.events.at(-1).usage, { requests: 2 });
    assert.equal(f.billed().billing.uncertain, true);
    assert.equal(f.billed().billing.accountedUsd, billing.reservationUsd);
    assert.ok(!JSON.stringify(f.events).includes(apiKey));
    assert.deepEqual(f.steps, ['create', 'write_file', 'run_tests', 'close']);
  }
});

test('a refusal after staging bills only verified usage and a failed usage write prevents publication', async () => {
  const f = fixture([
    ask(edit, check),
    { ...answer(), stop_reason: 'refusal', usage: { ...usage, requests: 99, cost: 0 } }
  ]);
  await assert.rejects(f.run(), /complete answer/);
  assert.equal(f.billed().billing.uncertain, false);
  assert.ok(f.billed().billing.accountedUsd > 0);
  assert.equal(f.events.at(-1).usage.requests, 2);
  assert.ok(!f.steps.includes('publish'));
  const interrupted = fixture([ask(edit, check), answer()]);
  interrupted.request.onEvent = e => {
    interrupted.events.push(e);
    if (e.type === 'usage') throw Error('Interrupted');
  };
  await assert.rejects(interrupted.run(), /Interrupted/);
  assert.equal(interrupted.events.filter(e => e.type === 'usage').length, 1);
  assert.deepEqual(interrupted.steps, ['create', 'write_file', 'run_tests', 'close']);
});

test('invalid batches, duplicate calls, aborted turns and unexpected terminal output fail closed', async () => {
  const excess = fixture(
    Array.from({ length: 6 }, (_, turn) =>
      ask(...Array.from({ length: 8 }, (_, i) => call('read-' + turn + '-' + i, 'read_file', { path })))
    )
  );
  await assert.rejects(excess.run(), /40 per run/);
  assert.equal(excess.steps.filter(step => step === 'read_file').length, 40);
  for (const reply of [
    ask(edit, call('bad', 'unavailable')),
    ask(edit, edit),
    ask(),
    ask(call('bad', 'read_file', [])),
    ask(...Array.from({ length: 9 }, (_, i) => ({ ...edit, id: 'id' + i }))),
    ask({ ...edit, input: { path, content: apiKey } }),
    { ...ask(edit), stop_reason: 'max_tokens' },
    { ...ask(edit), stop_reason: 'end_turn' }
  ]) {
    const f = fixture([reply]);
    await assert.rejects(f.run(), error => !error.message.includes(apiKey));
    assert.deepEqual(f.steps, ['create', 'close']);
    assert.equal(f.requests.length, 1);
  }
  for (const reply of [
    ask(edit),
    controller => {
      controller.abort();
      return Response.json(answer());
    }
  ]) {
    const f = fixture([ask(edit, check), reply]);
    await assert.rejects(f.run());
    assert.deepEqual(f.steps, ['create', 'write_file', 'run_tests', 'close']);
  }
});

test('matching command claims, real edits and successful checks on the latest candidate gate publication', async () => {
  for (const [batch, final] of [
    [ask(check), answer()],
    [ask(check, edit), answer()],
    [ask(edit, check), answer({ summary: 'missing outcome' })],
    [ask(edit, check), answer({ ...completed, questions: ['Really?'] })],
    ...[
      { filesChanged: ['other.js'] },
      { commandsRun: [] },
      { commandsRun: [{ command: 'node', exitCode: 0 }] },
      { commandsRun: [claim, { command: 'made-up', exitCode: 0 }] },
      { criteria: [{ id: 'AC1', status: 'not_met', evidence: 'Missing' }] }
    ].map(fields => [ask(edit, check), answer({ ...completed, evidence: { ...completed.evidence, ...fields } })])
  ]) {
    const f = fixture([batch, final]);
    await assert.rejects(f.run());
    assert.equal(f.steps.at(-1), 'close');
    assert.ok(!f.steps.includes('publish'));
  }
});

test('a blocked worker or one awaiting an answer discards its candidate and reports no file changes', async () => {
  for (const fields of [
    { outcome: 'needs_input', questions: ['Which field?'] },
    {
      outcome: 'blocked',
      blocker: {
        kind: 'capability_unavailable',
        owner: 'peyton',
        reason: 'Missing runtime.',
        nextAction: 'Add runtime.'
      }
    }
  ]) {
    const f = fixture([ask(edit), answer({ ...completed, evidence: { filesChanged: [path] }, ...fields })]);
    const result = await f.run();
    assert.equal(result.outcome, fields.outcome);
    assert.deepEqual(result.evidence.filesChanged, []);
    assert.deepEqual(f.steps, ['create', 'write_file', 'close']);
  }
});

test('AI-24: an autonomous Claude turn can recover one truncation without accepting partial edits or increasing the grant', async () => {
  const cut = {
    ...ask(call('partial', 'write_file', { path, content: 'incomplete edit' })),
    stop_reason: 'max_tokens',
    usage: { ...usage, output_tokens: 6000 }
  };
  const goal = f => {
    f.request.run.context = { ticket: { objectiveId: 'project-objective:demo' } };
    return f;
  };
  const f = goal(fixture([ask(edit), cut, ask(check), answer()]));
  await f.run();
  assert.deepEqual(f.steps, ['create', 'write_file', 'run_tests', 'publish', 'close']);
  assert.deepEqual(
    f.requests.map(r => r.body.max_tokens),
    [6000, 6000, 12000, 6000]
  );
  assert.deepEqual(f.requests[1].body.messages, f.requests[2].body.messages);
  assert.doesNotMatch(JSON.stringify(f.requests), /incomplete edit/);
  assert.equal(f.events.at(-1).usage.output_tokens, 6135);
  assert.equal(f.events.at(-1).requests, 4);
  const twice = goal(fixture([cut, cut]));
  await assert.rejects(twice.run(), /truncated/);
  assert.deepEqual(twice.steps, ['create', 'close']);
  assert.equal(twice.requests.length, 2);
  const limited = goal(fixture([cut, answer()], { maxOutputTokens: 6000 }));
  await assert.rejects(limited.run(), /truncated/);
  assert.equal(limited.requests.length, 1);
  const missing = goal(fixture([{ ...cut, usage: null }]));
  await assert.rejects(missing.run(), /Missing Anthropic/);
  assert.equal(missing.requests.length, 1);
  assert.ok(missing.billed().billing.uncertain);
});

test('risk-first Claude edits require observed tests before staging and matching evidence before promotion', async () => {
  const ticket = { objectiveId: 'project-objective:automated', riskFirst: 'Verify the offline calculation.' };
  const run = (turns, checks = [0, 0]) => {
    const f = fixture(turns, {}, checks);
    f.request.run.context = { ticket };
    return f;
  };
  const success = answer({
    ...completed,
    riskProbe: { status: 'passed', evidence: 'Observed the existing calculation.', ...claim }
  });
  const first = ask(call('probe', 'run_tests', { runtime: 'node' }));
  const f = run([ask(call('early', 'write_file', edit.input)), first, ask(edit, check), answer(), success]);
  await f.run();
  assert.deepEqual(f.steps, ['create', 'run_tests', 'write_file', 'run_tests', 'publish', 'close']);
  assert.match(f.requests[1].body.messages.at(-1).content[0].content, /No edit made/);
  assert.equal(f.events.at(-1).requests, 5);
  const invalid = run([first, ask(edit, check), answer(), answer()]);
  await assert.rejects(invalid.run(), /risk probe/);
  assert.ok(!invalid.steps.includes('publish'));
  const failed = run([first, ask(edit), success, success], [1]);
  await assert.rejects(failed.run(), /passing risk probe/);
  assert.deepEqual(failed.steps, ['create', 'run_tests', 'close']);
});

test('a goal can correct one unsupported completion but cannot publish a no-op', async () => {
  const goal = turns => {
    const f = fixture(turns);
    f.request.run.context = { ticket: { objectiveId: 'project-objective:automated' } };
    return f;
  };
  const f = goal([answer(), ask(edit, check), answer()]);
  await f.run();
  assert.deepEqual(f.steps, ['create', 'write_file', 'run_tests', 'publish', 'close']);
  const stalled = goal([answer(), answer()]);
  await assert.rejects(stalled.run(), /lacks matching/);
  assert.deepEqual(stalled.steps, ['create', 'close']);
});
