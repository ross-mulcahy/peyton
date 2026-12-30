import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { browserCheck, browserSetup } from '../lib/verification.mjs';
import { temporaryWorkspace } from './temporary-workspace.mjs';
import { parseJourney } from '../lib/goal-browser.mjs';
import { customerProfile, outcomeCheck } from '../lib/customer-outcome.mjs';
import { approvalPanel } from '../public/approve-examples.js';
import { calendarTime } from '../public/customer-examples.js';

const chrome = process.env.PEYTON_REQUIRE_CHROME === '1' || (await browserSetup()).available;
const options = { timeout: 180000, skip: !chrome && 'Chrome is unavailable.' };
const step = (action, testId = '', value = '') => ({ action, testId, value });
const click = id => step('click', id);
const fill = (id, value) => step('fill', id, value);
const result = value => step('text', 'result', value);

async function exercise(t, example, source, pass, missedStep = example.steps.length) {
  const config = customerProfile(example);
  const { dir } = await temporaryWorkspace(t, 'peyton-customer-browser-');
  await mkdir(join(dir, 'web'));
  await writeFile(join(dir, 'web/index.html'), '<!doctype html><meta charset="utf-8">' + source);
  const replay = await browserCheck(config, {
    root: dir,
    output: dir,
    goalDeployment: true,
    privateWeb: true,
    goalApi: true,
    signal: new AbortController().signal,
    onEvent() {},
    exactOutcome: true,
    monitorOnly: true,
    requireOutcome: true
  });
  assert.equal(replay.viewports.length, 2, replay.error);
  const expected = name => (typeof pass === 'boolean' ? pass : pass[name]);
  assert.equal(outcomeCheck(example, replay).passed, expected('desktop') && expected('mobile'), replay.error);
  for (const v of replay.viewports) {
    assert.equal(v.passed, expected(v.name), replay.error);
    assert.equal(v.pageErrors, 0, replay.error);
    if (!expected(v.name)) {
      assert.equal(replay.checks.find(c => c.viewport === v.name && !c.passed)?.missedStep, missedStep, replay.error);
      assert.match(v.error, /assertion did not become true|protected save conflict/);
    }
  }
  assert.deepEqual(replay.evidenceFiles, []);
  return replay;
}

const calendar = {
  task: 'After one change two days ago and two yesterday, show only the two from yesterday.',
  steps: [
    click('record'),
    step('nextDay'),
    click('record'),
    click('record'),
    step('nextDay'),
    click('report'),
    result('Since yesterday 2 changes')
  ]
};
const overlap = {
  task: 'Two people edit the same note. Keep the first save and warn the second person without losing the draft.',
  steps: [
    fill('note', 'Order fan'),
    step('secondSession'),
    fill('note', 'Repair pump'),
    step('firstSession'),
    click('save'),
    step('secondSession'),
    click('save'),
    step('firstSession'),
    step('reload'),
    result('Saved Order fan')
  ]
};

test('only independent examples can control the calendar or change editor sessions', async () => {
  for (const example of [calendar, overlap]) {
    const config = customerProfile(example);
    await assert.rejects(browserCheck(config, { goalDeployment: true }), /disposable/);
    await assert.rejects(
      browserCheck(structuredClone(config), {
        goalDeployment: true,
        privateWeb: true,
        monitorOnly: true,
        exactOutcome: true
      }),
      /Unsupported/
    );
    assert.throws(() => {
      config.steps[0].action = 'screenshot';
    }, TypeError);
    const source = JSON.stringify({ steps: example.steps });
    assert.throws(() => parseJourney(source));
    assert.equal(parseJourney(source, true).steps.length, example.steps.length);
    for (const control of [step('nextDay', 'target'), step('nextDay', '', 'arbitrary date'), step('firstSession')]) {
      assert.throws(() => parseJourney(JSON.stringify({ steps: [control, ...example.steps] }), true));
    }
  }
});

test('calendar checks use local midnight in summer and across the 25-hour day in Dublin', () => {
  const dublin = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Dublin',
    dateStyle: 'short',
    timeStyle: 'short'
  });
  const times = screen => [0, 1, 2].map(day => dublin.format(calendarTime(2, day, screen)));
  assert.deepEqual(times('desktop'), ['12/07/2026, 23:30', '13/07/2026, 00:30', '14/07/2026, 09:00']);
  assert.deepEqual(times('mobile'), ['24/10/2026, 23:30', '25/10/2026, 00:30', '26/10/2026, 16:00']);
  const panel = approvalPanel({ status: 'awaiting_examples', product: { outcome: calendar } });
  assert.match(String(panel), /July.*October clock change.*23:30.*00:30.*09:00.*16:00/);
});

test(
  'Control Deck distinguishes yesterday from all history, UTC, rolling periods and midnight minus 24 hours',
  options,
  async t => {
    const start = Date.now();
    for (const [rule, expected] of [
      ['ts>=new Date(now.getFullYear(),now.getMonth(),now.getDate()-1)', true],
      ['ts>=now.setHours(0,0,0,0)-86400000', { desktop: true, mobile: false }],
      ['ts>=now.setUTCHours(0,0,0,0)-86400000', false],
      ['Date.now()-ts<=86400000', false],
      ['Date.now()-ts<=36*36e5', false],
      ['Date.now()-ts<=48*36e5', false],
      ['true', false]
    ]) {
      const app = `<button id="add" data-testid="record">Add</button><button id="report" data-testid="report">Report</button><output id="out" data-testid="result"></output>
      <script>
      const historyRows = JSON.parse(localStorage.rows || '[]');
      add.onclick=()=>{historyRows.push(Date.now());localStorage.rows=JSON.stringify(historyRows)};
      report.onclick=()=>{const now=new Date();out.textContent='Since yesterday '+historyRows.filter(ts=>${rule}).length+' changes'};
      </script>`;
      await exercise(t, calendar, app, expected);
    }
    assert.ok(Math.abs(Date.now() - start) < 86400000);
  }
);

test(
  'Rackbook requires two isolated editors, a protected draft, a rejected save and the original note on reload',
  options,
  async t => {
    for (const store of ['state', 'records'])
      for (const mode of ['preserve', 'overwrite', 'ignore', 'lost']) {
        const app = `<input data-testid="note" id="draft" disabled><button data-testid="save" id="save" disabled>Save</button>
    <input value="Unrelated title"><p role="alert" id="notice"></p><output id="out" data-testid="result"></output>
    <script>
    if(!sessionStorage.visit && localStorage.seen) throw Error('Shared browser storage');
    sessionStorage.visit=localStorage.seen='yes';
    const headers={'Content-Type':'application/json','X-Workspace':localStorage.id??=crypto.randomUUID().replaceAll('-','').repeat(2)};
    let revision;
    const records=${store === 'records'};
    async function read(){const data=await(await fetch(records?'/api/records/notes?limit=10':'/api/state',{headers})).json();const state=records?data.items[0]??{revision:0}:data;revision=state.revision;out.textContent='Saved '+(state.data?.note??'');draft.disabled=save.disabled=false;}
    save.onclick=async()=>{
      if(${mode === 'ignore'}) { const old=revision; await read(); if(old!==revision)return; }
      if(${mode === 'overwrite'}) await read();
      const response=await fetch(records?'/api/records/notes/main':'/api/state',{method:'PUT',headers,body:JSON.stringify({revision,data:{note:draft.value,title:'Unrelated title'}})});
      if(${mode === 'lost'})draft.value='';
      if(response.status===409) notice.textContent='Another edit changed the note';
      await read();
    };
    read();
    </script>`;
        const report = await exercise(t, overlap, app, mode === 'preserve', mode === 'lost' ? 7 : undefined);
        if (mode === 'preserve') assert.ok(report.viewports.every(v => v.handledConflicts === 1));
        assert.doesNotMatch(JSON.stringify(report), /Order fan|Repair pump/);
      }
  }
);

test(
  'Power Ledger rejects rounded hours, binary halfway truncation and billing from rounded energy',
  options,
  async t => {
    for (const [watts, hours, days, expected, broken] of [
      ['24.7', '10.5', '10', '2.594 kWh, EUR 0.65', '(w*h*d/1000).toFixed(3)'],
      ['19.9', '1', '1', '0.020 kWh, EUR 0.00', 'roundedCost'],
      ['10', '0.5', '1', '0.005 kWh, EUR 0.00', '(w*Math.round(h)*d/1000).toFixed(3)']
    ]) {
      const example = {
        task: 'Round energy half up and calculate cost from unrounded energy at 25 cents per kWh.',
        steps: [fill('watts', watts), fill('hours', hours), fill('days', days), click('run'), result(expected)]
      };
      for (const correct of [true, false]) {
        const app = `<input data-testid="watts" id="watts"><input data-testid="hours" id="hours"><input data-testid="days" id="days">
      <button data-testid="run" id="run">Estimate</button><output id="out" data-testid="result"></output><script>
      run.onclick=()=>{
        const w=Number(watts.value),h=Number(hours.value),d=Number(days.value);
        const hundredthsWh=Math.round(w*10)*Math.round(h*10)*d;
        const energy=${correct || broken === 'roundedCost' ? '(Math.round(hundredthsWh/100)/1000).toFixed(3)' : broken};
        const euros=${!correct && broken === 'roundedCost' ? '(energy*0.25).toFixed(2)' : '(Math.round(hundredthsWh*25/100000)/100).toFixed(2)'};
        out.textContent=energy+' kWh, EUR '+euros;
      };</script>`;
        await exercise(t, example, app, correct);
      }
    }
  }
);

test('plain-language warnings preserve each edited field through a delayed refresh', options, async t => {
  const task = {
    task: 'Keep the draft and priority in the second window.',
    steps: [
      fill('note', 'Order fan'),
      step('secondSession'),
      fill('note', 'Repair pump'),
      step('select', 'priority', 'High'),
      step('firstSession'),
      click('save'),
      step('secondSession'),
      click('save'),
      result('Saved Order fan')
    ]
  };
  for (const [warning, good, fault = ''] of [
    ['This note was updated in your other window. Your draft is still here.', true],
    ['Not saved. This reminder was edited in another window.', true],
    ['This note has moved on since you opened it.', true],
    ['Conflict', false, 'priority.value="Low"'],
    ['Conflict', false, 'setTimeout(()=>draft.value="",1000)'],
    ['Conflict', false, 'setTimeout(()=>draft.value="",3000)'],
    ['Saved successfully', false],
    ['Saved. Nothing changed.', false]
  ]) {
    const source = `<input data-testid="note" id="draft" disabled>
      <select id="priority" data-testid="priority"><option>Low</option><option>High</option></select>
      <button id="save" data-testid="save">Save</button><output data-testid="result" id="out"></output><p role="alert" id="warning"></p>
      <script>
      const headers={'Content-Type':'application/json','X-Workspace':localStorage.id??=crypto.randomUUID().replaceAll('-','').repeat(2)};
      let revision;
      async function load(){
        const row=await(await fetch('/api/state',{headers})).json();
        revision=row.revision;
        if(row.data) out.textContent='Saved '+row.data.note;
        draft.disabled=false;
      }
      save.onclick=async()=>{
        const r=await fetch('/api/state',{method:'PUT',headers,body:JSON.stringify({revision,data:{note:draft.value,priority:priority.value}})});
        if(r.status===409){warning.textContent=${JSON.stringify(warning)};await load();${fault}}
      };
      load();</script>`;
    const report = await exercise(t, task, source, good, 8);
    if (!good) assert.match(outcomeCheck(task, report).error, fault ? /draft field/ : /visible warning/);
  }
});
