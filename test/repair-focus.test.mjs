import test from 'node:test';
import assert from 'node:assert/strict';
import { repairFocus } from '../lib/repair-focus.mjs';

const read = text => ({ type: 'command_execution', status: 'completed', exitCode: 0, text });
test('repair context maps overlapping source reads back to current code without echoing commands or duplicating lines', () => {
  const path = 'App.swift';
  const lines = Array.from({ length: 220 }, (_, i) => 'let field' + i + ' = false');
  lines[111] = '  private func unrelatedName() {';
  lines[114] = '    currentValue()';
  lines[118] = '  }';
  lines[180] = '  @MainActor private func startConnector() {';
  const files = new Map([[path, { bytes: Buffer.from(lines.join('\n')) }]]);
  const events = [
    read(`/bin/zsh -lc "sed -n '112,119p' App.swift; sed -n '113,118p;187,188p' App.swift; echo PRIVATE"`),
    { ...read('sed -n 25,32p App.swift'), exitCode: 2 },
    read('sed -n 42,46p ../App.swift')
  ];
  const result = repairFocus({ files }, [path, path], 'Connector', { events });
  const found = result.excerpts.find(e => e.symbol === 'unrelatedName' && e.start === 112);
  assert.match(found.source, /currentValue/);
  assert.equal(found.priorReads, 2);
  assert.ok(result.excerpts.some(e => e.symbol === 'startConnector'));
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|sed -n|field26|field43/);
  const seen = new Set();
  for (const e of result.excerpts)
    for (let i = e.start; i <= e.end; i++) {
      assert.ok(!seen.has(i));
      seen.add(i);
    }
  assert.deepEqual(repairFocus({ files }, [path], 'Connector', { events }), result);
});
test('repair context prioritises reviewer locations and stays bounded on large UTF-8 input', () => {
  const declarations = Array.from(
    { length: 100 },
    (_, i) => 'def validate_item_' + i + '():\n    return "' + '£'.repeat(250) + '"'
  );
  const files = new Map([['input.py', Buffer.from(declarations.join('\n'))]]);
  const result = repairFocus({ files }, ['input.py'], 'validate item', {
    locations: [{ file: 'input.py', line: 169 }]
  });
  assert.equal(result.excerpts[0].start, 169);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 12000);
  assert.ok(result.index.length && result.excerpts.length < 20);
});
test('repair context excludes unscreened locations, secrets, binary files and non-source files', () => {
  const files = new Map(
    [
      'not-declared.py',
      'build.sh',
      '../bad.py',
      'private/.git/file.py',
      'config.py',
      'binary.py',
      'credentials.js'
    ].map(path => [path, Buffer.from('def check_connector(): pass')])
  );
  files.set('config.py', Buffer.from('def check_connector():\n    return password'));
  files.set('binary.py', Buffer.from('def check_connector():\0'));
  assert.deepEqual(repairFocus({ files }, Array.from(files.keys()).slice(1), 'connector'), { excerpts: [], index: [] });
});
