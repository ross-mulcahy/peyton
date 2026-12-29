import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyTeam } from '../lib/team-verification.mjs';
import { goalTestProfile, runVerification, browserCheck, browserSetup } from '../lib/verification.mjs';
import { parseJourney } from '../lib/goal-browser.mjs';

const chrome = process.env.PEYTON_REQUIRE_CHROME === '1' || (await browserSetup()).available;
const needsChrome = { skip: chrome ? false : 'Google Chrome is required to exercise team workflows.' };
const value = 'Check server cooling';
const journey = JSON.stringify({
  steps: [
    { action: 'fill', testId: 'name', value },
    { action: 'click', testId: 'save' },
    { action: 'text', testId: 'result', value },
    { action: 'reload' },
    { action: 'text', testId: 'result', value }
  ]
});
async function fixture(t, broken = false, records = true) {
  const parent = await mkdtemp(join(await realpath(tmpdir()), 'peyton-team-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, 'source');
  await mkdir(join(root, 'web'), { recursive: true });
  await writeFile(
    join(root, 'web', 'index.html'),
    `<!doctype html><meta charset="utf-8">
  <input data-testid="name" id="task"><button data-testid="save" id="save" disabled>Assign</button>
  <p data-testid="result" id="result">Unassigned</p>
  <button data-testid="archive" id="archive" disabled>Archive</button>
  <button data-testid="nav-details" id="details" disabled>Details</button>
  <p data-testid="id" id="identifier" hidden></p>
  <script type="module">
    const headers={'X-Workspace':(localStorage.keyId ??= Array.from(crypto.getRandomValues(new Uint8Array(32)),n=>n.toString(16).padStart(2,'0')).join('')),'Content-Type':'application/json'};
    const get=async path=>(await fetch(path,{headers})).json();
    const {role}=await get('/api/access');
    const url='${records ? '/api/records/tasks/one' : '/api/state'}';
    const current=${records ? "(await get('/api/records/tasks')).items[0]" : 'await get(url)'};
    if(current?.data) result.textContent = current.data.name;
    if(role!=='viewer') save.disabled=archive.disabled=false;
    details.disabled=false;
    details.onclick=()=>{
      identifier.textContent='VM · '+current.data.name;
      identifier.hidden=false;
    };
    archive.onclick=async()=>{
      const changed=await fetch(url,{headers,method:'DELETE',body:JSON.stringify({revision:1})});
      if(changed.ok) result.textContent='Archived';
    };
    ${broken ? "if(role==='viewer') result.hidden=true;" : ''}
    save.onclick=async()=>{
      const saved=await fetch(url,{headers,method:'PUT',body:JSON.stringify({revision:0,data:{name:task.value}})});
      if(saved.ok) result.textContent=(await saved.json()).data.name;
    };
  </script>`
  );
  await writeFile(join(root, 'peyton.browser.json'), journey);
  await writeFile(join(root, 'entry.test.mjs'), "import test from 'node:test'; test('valid',()=>{});");
  return {
    root,
    outputDirectory: join(parent, 'proof'),
    signal: new AbortController().signal,
    onEvent: () => {},
    goalDeployment: true
  };
}
for (const broken of [false, true])
  test(
    'team delivery ' +
      (broken
        ? 'rejects a hidden handoff despite passing owner tests'
        : 'replays the editor save for an invited viewer'),
    needsChrome,
    async t => {
      const options = await fixture(t, broken);
      const { report } = await runVerification({
        ...options,
        project: {
          path: options.root,
          goalProject: true,
          goalRuntime: 'node',
          goalWeb: true,
          goalApi: true,
          goalSelfHosted: true,
          goalPersistent: true,
          testProfile: goalTestProfile()
        }
      });
      const team = report.checks.find(c => c.kind === 'team-workflow');
      assert.equal(
        report.checks.find(c => c.kind === 'browser-ui')?.passed,
        true,
        JSON.stringify(report.checks.map(c => [c.name, c.error]))
      );
      assert.equal(team?.passed, !broken, JSON.stringify(team));
      assert.equal(report.passed, !broken);
      if (broken) assert.match(team.error, /mobile viewer/);
      else {
        assert.equal(team.writes, 1);
        assert.equal(team.sharedTextChecks, 1);
      }
      assert.doesNotMatch(JSON.stringify(team), /Check server cooling|[a-f0-9]{64}|Cookie/);
    }
  );
test('shared state also checks stale edits and revoked access', needsChrome, async t => {
  const options = await fixture(t, false, false);
  const team = await verifyTeam(parseJourney(journey), options, browserCheck);
  assert.equal(team.passed, true, JSON.stringify(team));
  assert.equal(team.sharedTextChecks, 1);
});
test('a viewer can follow safe navigation to a formatted saved identifier', needsChrome, async t => {
  const options = await fixture(t);
  const config = parseJourney(journey.replaceAll(value, '102'));
  config.steps.splice(
    -1,
    1,
    { action: 'click', testId: 'nav-details' },
    { action: 'text', testId: 'id', value: 'VM · 102' }
  );
  const team = await verifyTeam(config, options, browserCheck);
  assert.equal(team.passed, true, JSON.stringify(team));
  assert.equal(team.sharedTextChecks, 1);
});
test('archived records stay available by id without claiming a visible handoff', needsChrome, async t => {
  const options = await fixture(t);
  const config = parseJourney(journey);
  config.steps.push({ action: 'click', testId: 'archive' }, { action: 'text', testId: 'result', value: 'Archived' });
  const team = await verifyTeam(config, options, browserCheck);
  assert.equal(team.passed, true, JSON.stringify(team));
  assert.equal(team.writes, 2);
  assert.equal(team.sharedTextChecks, 0);
});
test('a fresh browser recovers from launch failure without claiming a product save', async t => {
  const options = await fixture(t);
  let attempts = 0;
  const team = await verifyTeam(parseJourney(journey), options, async config => {
    if (++attempts === 1) return { passed: false, startupFailed: true };
    return { passed: true, viewports: config.viewports.map(v => ({ ...v, passed: true })) };
  });
  assert.equal(attempts, 3);
  assert.equal(team.recovery.length, 1);
  assert.equal(team.recovery[0].screen, 'desktop');
  assert.equal(team.recovery[0].delayMs, 1000);
  assert.equal(team.passed, true, JSON.stringify(team));
  assert.match(team.name, /Sample save only/);
  assert.equal(team.writes, 0);
  assert.equal(team.sharedTextChecks, 0);
});
