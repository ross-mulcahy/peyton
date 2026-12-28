#!/usr/bin/env node
// Synthetic worker for the SSH protocol tests. Never contacts a model.
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import assert from 'node:assert/strict';
const args = process.argv.slice(2);
if (args.join(' ') === 'login status') {
  console.log('Logged in using ChatGPT');
} else {
  const value = name => args[args.indexOf(name) + 1];
  assert.equal(args[0], 'exec');
  assert.equal(value('--sandbox'), 'workspace-write');
  assert.ok(args.includes('features.apps=false') && args.includes('features.plugins=false'));
  assert.ok(args.includes('model_provider="openai"'));
  let prompt = '';
  for await (const chunk of process.stdin) prompt += chunk;
  assert.ok(prompt.includes('synthetic guest exercise'));
  const directory = value('--cd');
  const source = await readFile(join(directory, 'input.txt'), 'utf8');
  await writeFile(join(directory, 'result.txt'), 'Guest received ' + source);
  console.log(
    JSON.stringify({
      type: 'item.completed',
      item: { type: 'command_execution', command: 'node --test', exit_code: 0 }
    })
  );
  if (process.env.WAIT_FOR_LOOKUP) {
    for (let i = 0; i < 500; i++) {
      if (await readFile(join(process.env.HOME, 'gate'), 'utf8').catch(() => false)) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(await readFile(join(process.env.HOME, 'gate'), 'utf8'), 'ok');
  }
  console.log(
    JSON.stringify({
      type: 'item.completed',
      item: { type: 'file_change', changes: [{ path: join(directory, 'result.txt') }] }
    })
  );
  console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 123, output_tokens: 45 } }));
  await writeFile(
    value('--output-last-message'),
    JSON.stringify({
      outcome: 'completed',
      summary: 'Synthetic guest execution complete',
      deliverables: ['result.txt'],
      questions: [],
      evidence: { criteria: [], commandsRun: [{ command: 'node --test', exitCode: 0 }], filesChanged: ['result.txt'] }
    })
  );
}
