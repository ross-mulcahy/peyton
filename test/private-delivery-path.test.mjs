import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { createApp } from '../server.mjs';
import { browserSetup } from '../lib/verification.mjs';
import { temporaryWorkspace } from './temporary-workspace.mjs';
import { reviewedChain } from '../lib/server/delivery-evidence.mjs';
import { outcomeId } from '../lib/customer-outcome.mjs';

const step = (action, testId = '', value = '') => ({ action, testId, value });
const click = id => step('click', id);
const fill = value => step('fill', 'draft', value);
const task = (task, steps, value) => ({ task, steps: [...steps, step('text', 'result', value)] });
const history = task(
  'Show the change from yesterday and leave out the older entry.',
  [click('add'), step('nextDay'), click('add'), step('nextDay'), click('report')],
  'Yesterday 1'
);
const editing = task(
  'Keep the first note and keep a conflicting draft in another window.',
  [
    fill('Water plants'),
    step('secondSession'),
    fill('Buy pots'),
    step('firstSession'),
    click('save'),
    step('secondSession'),
    click('save'),
    step('firstSession'),
    step('reload')
  ],
  'Saved Water plants'
);
const ordinary = task('Show an empty activity list.', [click('report')], 'Yesterday 0');
const product = outcome => ({
  outcome,
  alternative: ordinary,
  ideas: [{ focus: 'usability', change: 'Use larger labels', benefit: 'Easy reading', measure: 'Read each label' }]
});
const page = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
  <button data-testid="add" id="add">Add</button><button data-testid="report" id="report">Report</button>
  <input data-testid="draft" id="draft" disabled><button data-testid="save" id="save" disabled>Save</button>
  <p role="alert" id="warning"></p><output id="result" data-testid="result"></output><script src="./app.js"></script>`;
const script = (records, broken) => `
const changes=JSON.parse(localStorage.events||'[]');
add.onclick=()=>{changes.push(Date.now());localStorage.events=JSON.stringify(changes)};
report.onclick=()=>{const now=new Date();result.textContent='Yesterday '+changes.filter(ts=>${broken ? 'Date.now()-ts<=86400000' : 'ts>=new Date(now.getFullYear(),now.getMonth(),now.getDate()-1)'}).length};
const headers={'Content-Type':'application/json','X-Workspace':localStorage.id??=crypto.randomUUID().replaceAll('-','').repeat(2)};
let revision;
async function read(){
  const response=await fetch('${records ? '/api/records/notes?limit=20' : '/api/state'}',{headers});
  if(response.status===401)return;
  const data=await response.json();
  const item=${records ? 'data.items[0]??{revision:0}' : 'data'};
  revision=item.revision;
  if(item.data)result.textContent='Saved '+item.data.note;
  draft.disabled=save.disabled=false;
}
save.onclick=async()=>{
  if(${broken}) await read();
  const res=await fetch('${records ? '/api/records/notes/main' : '/api/state'}',{method:'PUT',headers,body:JSON.stringify({revision,data:{note:draft.value}})});
  if(res.status===409) warning.textContent='Another edit changed the note';
  await read();
};
read();`;

test(
  'approved date and editor examples reach real delivery, and their faulty twins fail before review',
  { timeout: 600000 },
  async t => {
    if (process.env.PEYTON_REQUIRE_CHROME !== '1' && !(await browserSetup()).available)
      return t.skip('Chrome is unavailable.');
    const { dir, cleanup } = await temporaryWorkspace(t, 'peyton-full-delivery-');
    const workspace = 'personal',
      provider = 'codex',
      scenarios = new Map();
    let active = 0,
      peak = 0;
    async function worker({ run, directory, onEvent }) {
      const fixture = scenarios.get(run.projectId);
      const criteria = [{ id: 'AC1', status: 'met', evidence: 'The reminder controls are implemented in web/app.js.' }];
      if (run.type === 'scope') {
        active++;
        peak = Math.max(peak, active);
        await wait(350);
        active--;
        return {
          summary: 'Reminder book',
          product: product(fixture.task),
          tickets: [
            {
              title: 'Build reminder book',
              requirements: 'Implement reminders and a daily report.',
              acceptance: 'The reminder controls work.',
              phases: ['Build']
            }
          ]
        };
      }
      if (run.type === 'review') {
        fixture.reviewed = true;
        return { summary: 'Controls implemented.', verdict: 'approve', criteria, findings: [] };
      }
      assert.equal(run.type, 'execute');
      if (fixture.built) throw Error('The intentionally broken twin stays broken.');
      fixture.built = true;
      const files = {
        'web/index.html': page,
        'web/app.js': script(fixture.records, fixture.broken),
        'peyton.browser.json': JSON.stringify({ steps: ordinary.steps }),
        'report.test.mjs':
          "import test from 'node:test';import assert from 'node:assert/strict';test('empty report',()=>assert.equal([].length,0));"
      };
      await mkdir(join(directory, 'web'), { recursive: true });
      for (const [name, source] of Object.entries(files)) await writeFile(join(directory, name), source);
      const filesChanged = Object.keys(files);
      onEvent({
        type: 'file_change',
        text: 'Built reminder app',
        changes: filesChanged.map(path => ({ path })),
        status: 'completed'
      });
      return {
        outcome: 'completed',
        questions: [],
        summary: 'Implemented reminders.',
        deliverables: [],
        permissionRequest: null,
        blocker: null,
        evidence: { criteria, commandsRun: [], filesChanged }
      };
    }
    const app = createApp({
      dataDir: join(dir, 'personal'),
      goalRoot: join(dir, 'builds'),
      connectionOptions: { env: {} },
      checkCodex: async () => ({ available: true }),
      getModels: async () => [],
      workers: { codex: worker }
    });
    cleanup.defer(() => app.close());
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + app.server.address().port + '/api/';
    const csrf = (await (await fetch(base + 'state')).json()).csrf;
    async function post(url, input) {
      const response = await fetch(base + url, {
        method: 'POST',
        headers: { 'X-Peyton-Token': csrf, 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspace, ...input })
      });
      const result = await response.json();
      assert.equal(response.status, 200, JSON.stringify(result).slice(0, 250));
      return result;
    }
    await post('review/settings', { provider, enabled: true, deepseekMaxUsdPerTicket: 0, chatMaxUsdPerProjectDay: 0 });
    await post('queue/settings', { paused: true });
    for (const broken of [false, true])
      for (const mode of ['calendar', 'state', 'records']) {
        const project = await post('private-apps', {
          provider,
          approve: true,
          audience: 'local',
          device: 'local',
          requestId: crypto.randomUUID(),
          name: mode + ' reminders',
          brief: mode === 'calendar' ? 'Show changes since yesterday.' : 'Prevent lost drafts in two windows.'
        });
        scenarios.set(project.id, {
          project,
          broken,
          records: mode === 'records',
          task: mode === 'calendar' ? history : editing
        });
      }
    await post('queue/settings', { paused: false });
    const summary = () =>
      app.store
        .all('runs')
        .slice(-6)
        .map(r => [r.type, r.status, r.error, r.report?.checks?.at(-1)?.error]);
    const end = Date.now() + 540000;
    for (;;) {
      let done = 0;
      for (const [id, fixture] of scenarios) {
        const rows = app.store.where('local_settings', 'projectId', id);
        const row = rows.find(item => item.id.startsWith('project-objective:'));
        if (row.status === 'awaiting_examples') {
          assert.ok(!row.ticketIds);
          await post('projects/' + id + '/objectives', {
            approveExamples: row.id,
            proposal: row.proposal,
            approve: true
          });
        }
        const site = rows.find(item => item.id === 'project-site:' + id);
        if (fixture.broken) {
          assert.ok(!fixture.reviewed && !site && row.status !== 'delivered');
          if (
            app.store
              .where('runs', 'projectId', id)
              .some(run =>
                run.report?.checks.some(
                  check =>
                    check.kind === 'customer-outcome' &&
                    check.digest === outcomeId(fixture.task) &&
                    check.passed === false
                )
              )
          )
            done++;
        } else if (row.status === 'delivered') {
          assert.equal(site.active, row.release);
          assert.equal(site.status, 'healthy');
          assert.ok(fixture.reviewed && row.examplesApprovedAt);
          assert.deepEqual(reviewedChain(app.store, fixture.project, row).evidence, row.proof);
          done++;
        } else {
          const stopped = app.store.where('queue', 'projectId', id).find(j => j.status === 'paused');
          assert.ok(
            !stopped && row.status !== 'held',
            JSON.stringify([
              fixture.project.name,
              row.reason,
              site?.status,
              site?.healthHistory,
              stopped?.reason,
              summary()
            ])
          );
        }
      }
      if (done === scenarios.size) break;
      assert.ok(Date.now() < end, JSON.stringify(summary()));
      await wait(120);
    }
    assert.ok(peak <= 2);
    t.diagnostic('Peak simultaneous private plans: ' + peak);
  }
);
