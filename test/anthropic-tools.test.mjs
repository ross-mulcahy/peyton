import assert from 'node:assert/strict';
import { link, lstat, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { createAnthropicTools } from '../lib/anthropic-tools.mjs';
import { goalTestProfile } from '../lib/verification.mjs';
import { temporaryWorkspace } from './temporary-workspace.mjs';

const broken = 'export const add = (a,b) => a-b;\n';
const fixed = broken.replace('a-b', 'a+b');
const suite = `import test from 'node:test';
import assert from 'node:assert/strict';
import {add} from './math.mjs';
test('sum',()=>assert.equal(add(2,3),5));
`;
async function fixture(t, files = {}) {
  const { dir, cleanup } = await temporaryWorkspace(t, 'peyton-claude-tools-');
  const directory = join(dir, 'project');
  await mkdir(directory);
  const path = name => join(directory, name);
  for (const [name, text] of Object.entries(files)) await writeFile(path(name), text, { mode: 0o600 });
  const events = [];
  const controller = new AbortController();
  const run = { type: 'execute', allowEdits: true, context: { project: { path: directory } } };
  async function start(options = {}) {
    const api = await createAnthropicTools({
      directory,
      dataDir: dir,
      run,
      signal: controller.signal,
      onEvent: e => events.push(e),
      ...options
    });
    cleanup.defer(() => api.close());
    return api;
  }
  return { dir, path, run, events, controller, start };
}
const write = (api, path, content) => api.invoke('write_file', { path, content });
const check = async (api, runtime = 'node') => JSON.parse(await api.invoke('run_tests', { runtime }));

test('Claude sees staged changes, repairs a failing test, and publishes only the verified revision', async t => {
  const { start, path, events } = await fixture(t, { 'math.mjs': broken, 'math.test.mjs': suite, '.env': 'private' });
  const api = await start();
  assert.deepEqual(JSON.parse(await api.invoke('list_files', {})).paths, ['math.mjs', 'math.test.mjs']);
  assert.match(await api.invoke('replace_text', { path: 'math.mjs', old_text: 'a', new_text: 'x' }), /one exact match/);
  assert.match(await write(api, 'math.test.mjs', ''), /unchanged/);
  assert.match(await write(api, 'extra.test.mjs', 'test.skip("skipped",()=>{})'), /assertions/);
  assert.equal((await check(api)).passed, false);
  assert.equal(events.at(-1).status, 'failed');
  await api.invoke('replace_text', { path: 'math.mjs', old_text: 'a-b', new_text: 'a+b' });
  assert.equal(JSON.parse(await api.invoke('read_file', { path: 'math.mjs' })).content, fixed);
  assert.equal(await readFile(path('math.mjs'), 'utf8'), broken);
  assert.equal((await check(api)).passed, true);
  await write(api, 'lib/helper.js', 'export const answer = 42;');
  assert.equal(api.verified(), false);
  await assert.rejects(api.publish(), /passing suite/);
  const result = await check(api);
  assert.equal(result.tests, 1);
  assert.deepEqual(events.at(-1), {
    type: 'command_execution',
    text: 'node --test',
    command: result.command,
    status: 'completed',
    exitCode: 0
  });
  assert.equal(api.verified(), true);
  assert.deepEqual(api.changes(), ['math.mjs', 'lib/helper.js']);
  await api.publish();
  assert.equal(await readFile(path('math.mjs'), 'utf8'), fixed);
  assert.equal((await lstat(path('math.mjs'))).mode & 0o777, 0o600);
  assert.equal(await readFile(path('lib/helper.js'), 'utf8'), 'export const answer = 42;');
  assert.equal(await readFile(path('.env'), 'utf8'), 'private');
  assert.equal(events.at(-1).type, 'file_change');
  assert.deepEqual(events.at(-1).changes, [
    { path: 'math.mjs', kind: 'update' },
    { path: 'lib/helper.js', kind: 'add' }
  ]);
  await assert.rejects(api.publish());
});

test('Claude bootstraps Python from an empty folder, with no shell or empty-suite success', async t => {
  const { start, path, run } = await fixture(t);
  run.context.project.testProfile = goalTestProfile('python');
  const api = await start();
  assert.match(await api.invoke('run_tests', { runtime: 'python', argv: ['sh'] }), /Invalid/);
  assert.match(await api.invoke('run_tests', { runtime: 'node' }), /Unsupported/);
  await write(api, 'calc.py', 'VALUE = 42\n');
  assert.equal((await check(api, 'python')).passed, false);
  await assert.rejects(api.publish(), /passing suite/);
  await write(
    api,
    'test_calc.py',
    `import unittest
import calc
class TestCalc(unittest.TestCase):
    def test_value(self):
        self.assertEqual(calc.VALUE,42)
`
  );
  const result = await check(api, 'python');
  assert.equal(result.passed, true, JSON.stringify(result));
  assert.equal(result.tests, 1);
  await api.publish();
  assert.equal(await readFile(path('calc.py'), 'utf8'), 'VALUE = 42\n');
});

test('Claude excludes unsafe names, symlinks, ignored files and sensitive contents', async t => {
  const { dir, path, start } = await fixture(t, {
    '.gitignore': 'ignored.js\nplanned.js\n',
    'ignored.js': 'hidden',
    'secret.js': 'hidden',
    'ok.js': 'visible'
  });
  await symlink(dir, path('outside'));
  await symlink(path('ok.js'), path('alias.js'));
  const api = await start();
  assert.deepEqual(JSON.parse(await api.invoke('list_files', {})).paths, ['ok.js']);
  for (const name of [
    '../leak.js',
    'a/../leak.js',
    'a\\leak.js',
    '/tmp/leak.js',
    'outside/leak.js',
    'alias.js',
    '.env',
    '.git/config',
    'ignored.js',
    'planned.js',
    'secrets/token.js',
    'node_modules/a.js',
    'peyton.test-profile.json'
  ])
    await assert.rejects(write(api, name, 'bad'), /unsafe/);
  await assert.rejects(write(api, 'ok.js', '\x00'));
  await assert.rejects(write(api, 'ok.js', 'x'.repeat(262145)));
  await assert.rejects(write(api, 'ok.js', 'password = "' + 'x'.repeat(30) + '"'));
  assert.deepEqual(api.changes(), []);
  await link(path('ok.js'), path('duplicate.js'));
  await assert.rejects(start(), /Unsafe/);
});

test('Claude fails closed for nonexecution requests, unknown command profiles and local credentials', async t => {
  const { start, path, run, dir } = await fixture(t);
  await assert.rejects(start({ run: { ...run, type: 'review' } }));
  await assert.rejects(start({ run: { ...run, allowEdits: false } }));
  await assert.rejects(start({ run: { ...run, fileAccess: { mode: 'read-only' } } }));
  await assert.rejects(start({ run: { ...run, fileAccess: { path: dir } } }));
  const project = { testProfile: { commands: [{ kind: 'test', argv: ['sh', 'some-script.sh'] }] } };
  await assert.rejects(start({ run: { ...run, context: { project } } }), /supported/);
  const value = 'fixture-value-' + 'only';
  await writeFile(join(dir, 'connections.private.json'), JSON.stringify({ apiKey: value }));
  await writeFile(path('visible.js'), value);
  await assert.rejects(start(), /credential/);
});

test('Claude test code cannot write to the checkout or owner files, or race a new edit', async t => {
  const { start, path } = await fixture(t, { 'value.js': 'original' });
  const api = await start();
  await write(
    api,
    'test.mjs',
    `import assert from 'node:assert/strict';
import {writeFileSync,readFileSync} from 'node:fs';
import test from 'node:test';
test('limited permissions', () => {
  assert.throws(() => writeFileSync('./value.js','bad'));
  const owner = ${JSON.stringify(path('value.js'))};
  assert.throws(() => readFileSync(owner));
  assert.throws(() => writeFileSync(owner,'bad'));
  console.log('password = ' + 'x'.repeat(32));
});`
  );
  const checking = check(api);
  await assert.rejects(write(api, 'value.js', 'concurrent'), /unsafe/);
  const result = await checking;
  assert.equal(result.passed, true, JSON.stringify(result));
  assert.equal(result.log, 'Output withheld.');
  assert.equal(await readFile(path('value.js'), 'utf8'), 'original');
  assert.deepEqual(api.changes(), ['test.mjs']);
  await api.close();
  await assert.rejects(lstat(path('test.mjs')), { code: 'ENOENT' });
});

test('Claude refuses a stale source snapshot and cancellation before applying any changes', async t => {
  const { start, path, controller } = await fixture(t, { 'math.mjs': broken, 'math.test.mjs': suite });
  const api = await start();
  await write(api, 'math.mjs', fixed);
  assert.equal((await check(api)).passed, true);
  await writeFile(path('unrelated.js'), 'user edit');
  await assert.rejects(api.publish(), /changed/);
  assert.equal(await readFile(path('math.mjs'), 'utf8'), broken);
  controller.abort();
  await assert.rejects(api.publish(), { name: 'AbortError' });
  await assert.rejects(api.invoke('list_files', {}), { name: 'AbortError' });
});

test('Claude restores overwritten files and removes only its own additions when publication fails', async t => {
  const { start, path } = await fixture(t, { 'math.mjs': broken, 'math.test.mjs': suite });
  const api = await start({
    onEvent: event => {
      if (event.type === 'file_change') throw Error('interrupted');
    }
  });
  await write(api, 'math.mjs', fixed);
  await write(api, 'lib/helper.mjs', 'export const value = 42;');
  assert.equal((await check(api)).passed, true);
  await assert.rejects(api.publish(), /interrupted/);
  assert.equal(await readFile(path('math.mjs'), 'utf8'), broken);
  await assert.rejects(lstat(path('lib')), { code: 'ENOENT' });
});

test('Claude cannot use a passing Python suite to mask broken Node tests in a mixed project', async t => {
  const { start, path } = await fixture(t, {
    'math.mjs': broken,
    'math.test.mjs': suite,
    'test_health.py': `import unittest
class Health(unittest.TestCase):
    def test_health(self):
        self.assertTrue(True)
`
  });
  const api = await start();
  await write(api, 'math.mjs', broken + '\n');
  assert.equal((await check(api)).passed, false);
  const result = await check(api, 'python');
  assert.equal(result.passed, true);
  assert.deepEqual(result.pending, ['node']);
  await assert.rejects(api.publish(), /passing suite/);
  assert.equal(await readFile(path('math.mjs'), 'utf8'), broken);
  await write(api, 'math.mjs', fixed);
  assert.deepEqual((await check(api)).pending, ['python']);
  assert.deepEqual((await check(api, 'python')).pending, []);
  assert.equal(api.passingCommands().length, 2);
  await api.publish();
  assert.equal(await readFile(path('math.mjs'), 'utf8'), fixed);
});

test('hosted tests retain the screened journey and schema without exposing extra JSON to editing tools or Git', async t => {
  const { start, path, run } = await fixture(t, {
    'peyton.browser.json': '{"steps":[]}',
    'data.json': '{}',
    'hosted.test.mjs': `import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,existsSync} from 'node:fs';
test('schemas available',()=>{
  assert.equal(JSON.parse(readFileSync('web/peyton.records.json')).version,2);
  assert.deepEqual(JSON.parse(readFileSync('peyton.browser.json')).steps,[]);
  assert.equal(existsSync('data.json'),false);
});
`
  });
  await mkdir(path('web'));
  await writeFile(path('web/peyton.records.json'), '{"version":2}');
  const { collectSource } = await import('../lib/source-repository.mjs');
  assert.deepEqual([...(await collectSource(path(''), null)).files.keys()], ['hosted.test.mjs']);
  const api = await start();
  assert.deepEqual(JSON.parse(await api.invoke('list_files', {})).paths, ['hosted.test.mjs']);
  await assert.rejects(api.invoke('read_file', { path: 'peyton.browser.json' }));
  run.context.ticket = { objectiveId: 'project-objective:sample' };
  for (const path of ['peyton.browser.json', 'web/peyton.records.json']) {
    const result = await api.invoke('read_file', { path });
    assert.match(result, /Host-managed/);
    assert.doesNotMatch(result, /steps|version/);
    await assert.rejects(write(api, path, '{}'));
  }
  await assert.rejects(api.invoke('read_file', { path: 'data.json' }));
  await assert.rejects(write(api, 'web/peyton.records.json', '{}'));
  await write(api, 'web/help.mjs', 'export const enabled=true;');
  assert.equal((await check(api)).passed, true);
  await writeFile(path('web/peyton.records.json'), '{"version":3}');
  await assert.rejects(api.publish(), /changed/);
  await assert.rejects(lstat(path('web/help.mjs')), { code: 'ENOENT' });
});

test('only the authoring private ticket may generate and correct its own browser journey', async t => {
  const file = 'peyton.browser.json',
    journey = '{"steps":[]}';
  const { start, run, path } = await fixture(t, { 'math.mjs': fixed, 'math.test.mjs': suite });
  run.context.ticket = { objectiveJourney: 'generate' };
  await assert.rejects(write(await start(), file, journey));
  run.context.project.privateApp = true;
  delete run.context.ticket.objectiveJourney;
  await assert.rejects(write(await start(), file, journey));
  run.context.ticket.objectiveJourney = 'generate';
  const api = await start();
  await write(api, file, journey);
  assert.equal((await check(api)).passed, true);
  await api.publish();
  assert.equal(await readFile(path(file), 'utf8'), journey);
  await assert.rejects(write(await start(), file, '{}'));
  const extra = 'test/peyton-feedback.steps.json';
  const followup = await start();
  await write(followup, extra, journey);
  assert.equal((await check(followup)).passed, true);
  await followup.publish();
  assert.equal(await readFile(path(extra), 'utf8'), journey);
  await assert.rejects(write(await start(), 'test/not-allowed.json', journey));
  run.context.project.privateApp = false;
  await assert.rejects(write(await start(), extra, journey));
  run.context.project.privateApp = true;
  run.context.ticket.workCopy = { generatedJourney: true };
  await write(await start(), file, '{"steps":[{}]}');
});
