import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { runFiles, testGroups } from '../.github/ci/test-groups.mjs';
import { temporaryWorkspace } from './temporary-workspace.mjs';

const workflow = readFileSync(new URL('../.github/workflows/validate.yml', import.meta.url), 'utf8');
const { scripts } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('RL-08 · the macOS matrix runs every npm test file exactly once, including new files', () => {
  assert.equal(scripts.test, 'node --test test/*.test.mjs');
  const matrix = workflow.match(/^ +group: \[([^\]]+)\]/m)[1].split(', ');
  const names = readdirSync(new URL('../test/', import.meta.url));
  for (const input of [names, [...names, 'future-check.test.mjs', 'unrelated.mjs']]) {
    const groups = testGroups(input);
    assert.deepEqual(matrix, [...groups.keys()]);
    const expected = input.filter(name => /^[^.].*\.test\.mjs$/.test(name)).map(name => 'test/' + name);
    assert.deepEqual(matrix.flatMap(name => groups.get(name)).sort(), expected.sort());
    assert.ok(groups.get('native').includes('test/app-connector.test.mjs'));
    assert.ok(groups.get('native').includes('test/app-checks.test.mjs'));
  }
  assert.throws(() => testGroups(names.filter(name => name !== 'app-connector.test.mjs')), /Missing/);
  const updated = testGroups(['000-new.test.mjs', ...names]);
  for (const [group, files] of testGroups(names))
    assert.deepEqual(
      updated.get(group).filter(file => file !== 'test/000-new.test.mjs'),
      files
    );
  assert.ok(testGroups(names).get('quality').includes('test/goal-delivery.test.mjs'));
  assert.ok(testGroups(names).get('review').includes('test/verified-candidate.test.mjs'));
  assert.ok(testGroups(names).get('delivery').includes('test/upgrade-writes.test.mjs'));
});

test('RL-08 · hosted validation retains every local validation stage and requires the complete matrix', () => {
  const stages = [...workflow.matchAll(/^ +run: (npm run .+|node \.github\/ci\/test-groups\.mjs .+)$/gm)].map(
    ([, command]) => (command.startsWith('node ') ? 'npm test' : command)
  );
  assert.equal(stages.join(' && '), scripts.validate);
  assert.match(workflow, /fail-fast: false/);
  assert.match(workflow, /needs: checks\n/);
  assert.match(workflow, /RESULT: \$\{\{ needs\.checks\.result \}\}/);
  assert.match(workflow, /run: test "\$RESULT" = success/);
  assert.doesNotMatch(workflow, /continue-on-error:/);
  assert.match(workflow, /PEYTON_REQUIRE_CHROME: '1'\s+run: node \.github\/ci\/test-groups\.mjs/);
  assert.ok(
    workflow.includes("group: validate-${{ github.event_name == 'pull_request' && github.ref || github.run_id }}")
  );
  assert.ok(workflow.includes("cancel-in-progress: ${{ github.event_name == 'pull_request' }}"));
});

async function groupRunner(t) {
  const { dir } = await temporaryWorkspace(t, 'peyton-ci-');
  mkdirSync(join(dir, 'test'));
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return (file, cases) => {
    writeFileSync(join(dir, file), "import test from 'node:test';\n" + cases);
    return runFiles([file], 1, { cwd: dir, env, encoding: 'utf8' });
  };
}

test('RL-08 · a skipped browser check fails the actual group runner, even alongside expected platform skips', async t => {
  const run = await groupRunner(t);
  const guest = 'test/proxmox.test.mjs';
  const linux = "test.skip('Linux rejects a current writer but recovers a reused PID from a previous boot', () => {});";
  const pg =
    "test('a live PostgreSQL site exports a verified portable copy and an outage preserves it', t => t.skip('Add PostgreSQL binaries to PATH to run the disposable cluster.'));";
  assert.equal(run(guest, linux).status, 0);
  assert.equal(run('test/proxmox-site-backup.test.mjs', pg).status, 0);
  for (const result of [
    run(guest, linux + "test('browser', {skip: 'Chrome is unavailable.'}, () => {});"),
    run(guest, linux + linux),
    run('test/other.test.mjs', linux),
    run(
      'test/proxmox-site-backup.test.mjs',
      pg.replace('Add PostgreSQL binaries to PATH to run the disposable cluster.', 'Chrome is unavailable.')
    )
  ]) {
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Unexpected skipped test/);
  }
  assert.equal(run(guest, "test('failed', () => { throw Error('failed'); });").status, 1);
  assert.equal(run(guest, "test('passed', () => console.log('# SKIP'));").status, 0);
});

test('RL-08 · reject passing and failing TODOs and silent guards at the reported test location', async t => {
  const run = await groupRunner(t);
  const file = 'test/guards.test.mjs';
  for (const body of [
    "test('later', {todo: true}, () => {throw Error('broken')});",
    "test.todo('passes', () => {});",
    "test('later', t => t.todo('future'));"
  ]) {
    const result = run(file, body);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Unexpected TODO test/);
  }
  const guarded = run(
    file,
    `
    const available = false;
    import {describe} from 'node:test';
    test('first', () => {}); test('missing', () => { if (!available) return; throw Error('never'); });
    test('parent', async t => {
      await t.test('nested', async function () {
        if (!available) { return; }
        throw Error('never');
      });
    });
    test('empty', () => { return; });
    test('setup', () => { const ready = false; if (!ready) return; throw Error('never'); });
    test('log', () => { if (!available) { console.log('unavailable'); return; } throw Error('never'); });
    async function runCase() { if (!available) return; }
    test('named', runCase);
    const later = async () => { const ready = false; if (!ready) { console.warn('skip'); return; } };
    test('assigned', { timeout: 1000 }, later);
    test('sequential', () => { if (available) console.log('ready'); if (!available) return; });
    test('awaited', async () => { await Promise.resolve(); if (!available) return; });
    async function prepareBrowser() {}
    test('fixture', async () => { await prepareBrowser(); if (!available) return; });
    test('diagnostic', ctx => { ctx.diagnostic('missing'); return; });
    test('caught', async () => { try { await import('./missing.mjs'); } catch { return; } });
    test('branch', () => { switch (available) { case true: break; default: return; } });
    async function init() {}
    test('initialize', async () => { await init(); if (!available) return; });
    test('arbitrary', async () => {
      const arrange = async () => { await Promise.resolve(); };
      await arrange();
      if (!available) return;
    });
    describe('group', () => {
      test('inherited', runCase);
      describe('inner', () => test('closure', later));
    });
  `
  );
  assert.equal(guarded.status, 1);
  assert.match(guarded.stderr, /Silent early return .*missing/);
  assert.match(guarded.stderr, /Silent early return .*nested/);
  assert.match(guarded.stderr, /Silent early return .*empty/);
  for (const name of [
    'setup',
    'log',
    'named',
    'assigned',
    'sequential',
    'awaited',
    'fixture',
    'diagnostic',
    'caught',
    'branch',
    'initialize',
    'arbitrary',
    'inherited',
    'closure'
  ])
    assert.match(guarded.stderr, new RegExp('Silent early return .*' + name));
  assert.doesNotMatch(guarded.stderr, /first|parent/);
  const normal = run(
    file,
    `
    import assert from 'node:assert/strict';
    import {describe} from 'node:test';
    test('returns an assertion', () => { if (true) return assert.ok(true); });
    test('returns after checking', () => { assert.ok(true); if (true) return; });
    function checked() { const ready = true; if (ready) { assert.ok(ready); return; } }
    test('named check', checked);
    test('awaited assertion', async () => { await assert.doesNotReject(Promise.resolve()); return; });
    test('concurrent checks', async () => { await Promise.all([checked()]); return; });
    test('both checked', () => { if (true) assert.ok(true); else assert.fail(); return; });
    test('subtest', async t => { await t.test('child', checked); return; });
    test('checked error', () => { try { throw Error('expected'); } catch (e) { assert.equal(e.message, 'expected'); return; } });
    test('checked switch', () => { switch (true) { case true: assert.ok(true); return; default: assert.fail(); } });
    test('checked helper', async () => { const init = async () => { assert.ok(true); }; await init(); return; });
    function shadowed() { if (true) return; }
    describe('scope', () => {
      const shadowed = checked;
      test('local', shadowed);
    });
    function register(shadowed) { test('parameter', shadowed); }
    register(checked);
    for (const [shadowed] of [[checked]]) test('destructured', shadowed);
    test('helper', () => {
      function helper() { if (true) return; }
      helper();
      assert.ok('if (!available) return;');
    });
  `
  );
  assert.equal(normal.status, 0, normal.stdout + normal.stderr);
});
