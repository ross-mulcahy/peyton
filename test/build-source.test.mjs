import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSourceContext, sourceReceipt } from '../lib/build-source.mjs';

function fixture() {
  const path = '/copy';
  const files = new Map([
    [
      'app.py',
      Buffer.from(
        'def render_item(row):\n    return format_line(row)\n\ndef format_line(row):\n    return row.strip()\n\ndef unrelated():\n    return 3\n'
      )
    ]
  ]);
  const project = {
    autonomy: 'L4',
    isolation: 'ticket',
    projectFolder: '/base',
    path,
    folderAccess: { mode: 'read-write', path },
    testProfile: { enabled: true, sources: ['app.py'] }
  };
  const ticket = { id: 'ticket', requirements: 'Fix render_item when whitespace is present.' };
  const run = { type: 'execute', provider: 'codex', queueId: 'q', allowEdits: true, context: { project, ticket } };
  return { run, project, ticket, baseline: { root: path, files } };
}
test('AU-41 retrieval selects named declarations before their local helpers and saves only provenance', () => {
  const { run, baseline } = fixture();
  const items = buildSourceContext(run, baseline);
  assert.deepEqual(
    items.map(i => [i.symbol, i.start, i.end]),
    [
      ['render_item', 1, 2],
      ['format_line', 4, 5]
    ]
  );
  assert.ok(items.every(i => i.kind === 'untrusted_working_copy_excerpt'));
  const receipt = sourceReceipt(items);
  assert(!JSON.stringify(receipt).includes('strip'));
  assert.equal(receipt[0].sha256.length, 64);
  baseline.files.set('app.py', Buffer.from('def render_item(row):\n    return row.lower()'));
  const fresh = buildSourceContext(run, baseline);
  assert.notEqual(sourceReceipt(fresh)[0].sha256, receipt[0].sha256);
  assert.equal(fresh.length, 1);
});
test('AU-41 skip undeclared, ambiguous, oversized, sensitive and binary inputs and ordinary words', () => {
  const { run, baseline, project, ticket } = fixture();
  const def = baseline.files.get('app.py');
  for (const path of [
    '.env/helper.py',
    'secrets/token.py',
    '../app.py',
    '/else.py',
    'app.bin',
    'node_modules/lib.py'
  ]) {
    project.testProfile.sources = [path];
    baseline.files.set(path, def);
    assert.deepEqual(buildSourceContext(run, baseline), []);
  }
  project.testProfile.sources = ['app.py', 'other.py'];
  baseline.files.set('other.py', def);
  assert.deepEqual(buildSourceContext(run, baseline), []);
  project.testProfile.sources = ['app.py'];
  for (const text of ['password = "sensitive"', '\u0000', 'x'.repeat(2800), 'x'.repeat(300000)]) {
    baseline.files.set('app.py', Buffer.from('def render_item():\n    ' + text));
    assert.deepEqual(buildSourceContext(run, baseline), []);
  }
  ticket.requirements = 'Use search to find the next item';
  baseline.files.set('app.py', Buffer.from('def search():\n    return 0'));
  assert.deepEqual(buildSourceContext(run, baseline), []);
});
test('AU-41 worker authorization and phase scope govern access to excerpts', () => {
  const { run, baseline, project } = fixture();
  for (const overrides of [
    { type: 'review' },
    { queueId: null },
    { retryOf: 'prior' },
    { benchmarkTextOnly: true },
    { provider: 'openrouter' },
    { allowEdits: false }
  ])
    assert.deepEqual(buildSourceContext({ ...run, ...overrides }, baseline), []);
  for (const overrides of [
    { autonomy: 'L3' },
    { path: '/different' },
    { permissions: [{}] },
    { folderAccess: { mode: 'read-only', path: project.path } },
    { testProfile: { ...project.testProfile, ticketIds: ['other'] } }
  ])
    assert.deepEqual(
      buildSourceContext({ ...run, context: { ...run.context, project: { ...project, ...overrides } } }, baseline),
      []
    );
  assert.deepEqual(buildSourceContext(run, { ...baseline, root: '/other' }), []);
});
test('AU-41 deterministic limits on UTF-8 bytes and declaration count', () => {
  const { run, baseline, project, ticket } = fixture();
  project.testProfile.sources = ['app.ts'];
  const names = ['formatOne', 'formatTwo', 'formatThree', 'formatFour', 'formatFive'];
  ticket.requirements = names.join(' ');
  baseline.files.set(
    'app.ts',
    Buffer.from(
      names.map(name => 'export function ' + name + '() {\n  return "' + '界'.repeat(600) + '";\n}').join('\n')
    )
  );
  const data = buildSourceContext(run, baseline);
  assert.equal(data.length, 2);
  assert.ok(Buffer.byteLength(JSON.stringify(data)) <= 4800);
  assert.equal(data[0].end, 3);
});
