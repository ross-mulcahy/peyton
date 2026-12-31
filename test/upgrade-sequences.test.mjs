import test from 'node:test';
import assert from 'node:assert/strict';
import { browserSetup } from '../lib/verification.mjs';
import { fixture } from './private-upgrade-fixture.mjs';
import { followUp, saveActions } from '../lib/server/upgrade-save.mjs';
import { readNotices } from '../lib/server/upgrade-view.mjs';

const available = process.env.PEYTON_REQUIRE_CHROME === '1' || (await browserSetup()).available;
const options = { timeout: 90000, skip: !available && 'Chrome is unavailable.' };
const saved = {
  items: [
    { title: 'Bread', done: false, note: 'second shelf' },
    { title: 'Soup', done: false, note: 'no salt' }
  ]
};

// The form moves each time the list is redrawn. In particular, Enter and
// click must each work twice without a reload or a test-supplied revision.
const list = ({ beforeSave = '', afterSave = '', onLoad = '', date = false } = {}) => `
  document.body.innerHTML='<ul id="rows"></ul><form id="form"><input id="draft" data-testid="title" required>${date ? '<input type="date" id="due" data-testid="due">' : ''}<button data-testid="add">Add</button></form>';
  let {revision,data}=await(await fetch('/api/state')).json();
  const write=async()=>{
    const r=await fetch('/api/state',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({revision,data})});
    if(!r.ok)throw Error();
    revision=(await r.json()).revision;
  };
  function render(){
    rows.replaceChildren();
    for(const entry of data.items){
      const row=document.createElement('li');
      row.textContent=entry.title;rows.append(row);
    }
  }
  render();
  ${onLoad}
  let keyboard=false;
  draft.onkeydown=e=>{keyboard=e.key==='Enter'};
  form.onsubmit=async e=>{
    e.preventDefault();
    ${beforeSave}
    data.items.push({title:draft.value,done:false${date ? ',due:due.value' : ''}});
    await write();render();draft.value='';
    ${afterSave}
  };
`;

const tasks = [
  {
    steps: [
      { action: 'fill', testId: 'title', value: 'Coffee' },
      { action: 'fill', testId: 'due', value: '2027-01-21' },
      { action: 'click', testId: 'add' }
    ]
  }
];

test('a matching date validation notice below the first screen survives an app restyle', options, async t => {
  const live = list({
    date: true,
    onLoad:
      "const message=document.createElement('div');message.setAttribute('role','status');message.style.marginTop='110vh';document.body.append(message);",
    beforeSave: "if(!due.value){message.textContent='Choose a date';return}"
  });
  const { site, write, publish, active } = await fixture(t, live);
  await write('state', 0, saved);
  const changed = await publish(live + '// restyle', undefined, undefined, { tasks });
  assert.notEqual(changed, active);
  assert.deepEqual(await site.admin('state'), { revision: 1, data: saved });
});

test('notices must be reachable through the page and its panels without moving either', options, async t => {
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({
    ...(process.platform === 'linux' ? { executablePath: '/usr/bin/chromium' } : { channel: 'chrome' }),
    chromiumSandbox: true,
    headless: true
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 640, height: 360 }, serviceWorkers: 'block' });
  await page.setContent(`<!doctype html>
    <div id="panel" style="overflow:auto;height:60px">
      <div role="alert">Fecha obligatoria</div><div style="height:150px"></div>
      <small>20 characters max</small><div style="height:110px"></div>
    </div>
    <div style="height:10px;overflow:hidden"><p>Clipped below</p></div>
    <div style="height:1px;overflow:clip"><span>Clipped line</span></div>
    <div role="status"><span style="opacity:0">Transparent text</span></div>
    <div style="color:transparent">Transparent color</div>
    <div style="clip-path:inset(100%)">Clipped by mask</div>
    <p hidden>Hidden text</p><div style="visibility:hidden">Invisible text</div>
    <div style="position:fixed;top:110vh"><span>Fixed outside</span></div>
    <div style="position:fixed;left:-200vw">Off left</div>
    <button><span>Action</span></button><ul><li><div>List content</div></li></ul>
    <p style="margin-top:110vh">List full</p>`);
  const expected = ['Fecha obligatoria', '20 characters max', 'List full'];
  assert.deepEqual(await readNotices(page), expected);
  await page.evaluate(() => (globalThis.document.body.style.overflow = 'hidden'));
  assert.deepEqual(await readNotices(page), expected.slice(0, 2));
  await page.evaluate(() => (globalThis.document.body.style.overflow = ''));
  const offsets = () =>
    page.evaluate(() => [globalThis.scrollY, globalThis.document.getElementById('panel').scrollTop]);
  assert.deepEqual(await offsets(), [0, 0]);
  await page.evaluate(() => {
    globalThis.document.getElementById('panel').scrollTop = 100;
    globalThis.scrollTo(0, globalThis.document.documentElement.scrollHeight);
  });
  const scrolled = await offsets();
  assert.ok(scrolled.every(value => value > 0));
  assert.deepEqual(await readNotices(page), expected);
  assert.deepEqual(await offsets(), scrolled);
});

async function held(t, original, candidate, steps = []) {
  const { site, active, write, publish } = await fixture(t, original);
  await write('state', 0, saved);
  await assert.rejects(
    publish(candidate, undefined, undefined, { tasks: steps }),
    e => e.status === 409 && !e.retryDeployment && !e.displayReview && /saved data/.test(e.message)
  );
  assert.equal(site.current().hash, active);
  assert.deepEqual(await site.admin('state'), { revision: 1, data: saved });
}

for (const [name, change] of [
  ['a keyboard add loses prior items in memory', { afterSave: 'if(keyboard)data.items=[]' }],
  ['a second save uses an obsolete revision', { afterSave: 'revision--' }],
  [
    'a title collision replaces a hidden note',
    { beforeSave: 'data.items=data.items.filter(row=>row.title!==draft.value)' }
  ],
  [
    'an optional date causes damage only on an empty keyboard submission',
    { date: true, beforeSave: 'if(keyboard&&!due.value)data.items=[]' }
  ],
  [
    'a previously read-only row gains a destructive action after an add',
    {
      afterSave: `
      const erase=document.createElement('button');erase.textContent='Remove';
      erase.onclick=()=>{data.items=[];write()};
      rows.firstElementChild.append(erase);
    `
    }
  ],
  [
    'a document listener turns static text into an unknown write',
    {
      onLoad: `
    const icon=document.createElement('span');icon.textContent='✕';document.body.append(icon);
    document.addEventListener('click',e=>{if(e.target===icon){data.items=[];write()}});
  `
    }
  ],
  [
    'an add introduces a new delegated pointer action',
    {
      afterSave: `
    document.addEventListener('pointerup',e=>{if(e.target.matches('li')){data.items=[];write()}});
  `
    }
  ]
]) {
  test('private upgrade holds when ' + name, options, t =>
    held(t, list({ date: change.date }), list(change), change.date ? tasks : [])
  );
}

test('repeated saves, existing titles and optional dates preserve the original records', options, async t => {
  const { site, active, write, publish } = await fixture(t, list({ date: true }));
  await write('state', 0, saved);
  assert.notEqual(await publish(list({ date: true }) + '// layout', undefined, undefined, { tasks }), active);
  assert.deepEqual(await site.admin('state'), { revision: 1, data: saved });
});

test('a document listener may close a menu but cannot turn a pointer release into a write', options, async t => {
  const app = unsafe =>
    list({
      onLoad: `
    const icon=document.createElement('span');icon.textContent='Dismiss';document.body.append(icon);
    document.addEventListener('click',()=>{document.body.dataset.menu='closed'});
    document.addEventListener('pointerup',e=>{
      if(e.target===icon&&e.isTrusted){${unsafe ? 'data.items=[];write()' : "icon.dataset.dismissed='true'"}}
    });
  `
    });
  await held(t, app(false), app(true));
  const { site, active, write, publish } = await fixture(t, app(false));
  await write('state', 0, saved);
  assert.notEqual(await publish(app(false) + '// restyle'), active);
  assert.deepEqual(await site.admin('state'), { revision: 1, data: saved });
});

for (const event of ['click', 'dblclick']) {
  test('a list ' + event + ' listener can close a menu but cannot erase saved items', options, async t => {
    const app = unsafe =>
      list({
        onLoad: `
      rows.addEventListener('${event}',e=>{
        if(e.isTrusted && e.target===rows.lastElementChild) {
          ${unsafe ? 'data.items=[];write()' : "rows.dataset.menu='closed'"}
        }
      });
    `
      });
    await held(t, app(false), app(true));
    const { site, active, write, publish } = await fixture(t, app(false));
    await write('state', 0, saved);
    assert.notEqual(await publish(app(false) + '// restyle'), active);
    assert.deepEqual(await site.admin('state'), { revision: 1, data: saved });
  });
}

const keyboardApp = enter => `
    document.body.innerHTML='<ul id="rows"></ul><input id="draft" data-testid="title"><button id="submit" data-testid="add">Add</button>';
    let {revision,data}=await(await fetch('/api/state')).json();
    for (const item of data.items) {
      const row=document.createElement('li');row.textContent=item.title;rows.append(row);
    }
    submit.onclick=async()=>{
      data.items.push({title:draft.value,done:false});
      const r=await fetch('/api/state',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({revision,data})});
      revision=(await r.json()).revision;draft.value='';
    };
    if(${enter !== undefined}) document.addEventListener('keydown',e=>{
      if(e.key==='Escape')draft.value='';
      if(e.key==='Enter'&&e.target===draft){${enter ?? ''}}
    });
  `;
const approvedAdd = [{ steps: [tasks[0].steps[0], tasks[0].steps[2]] }];
const enterSaves = keyboardApp('submit.click()');

test('a non-form Escape shortcut is harmless but Enter cannot lose a save', options, async t => {
  await held(t, enterSaves, keyboardApp(''), approvedAdd);
  await held(t, enterSaves, keyboardApp('if(data.items.length>2)data.items=[];submit.click()'), approvedAdd);
  const { site, active, write, publish } = await fixture(t, keyboardApp(''));
  await write('state', 0, saved);
  assert.notEqual(await publish(keyboardApp('') + '// restyle', undefined, undefined, { tasks: approvedAdd }), active);
  assert.deepEqual(await site.admin('state'), { revision: 1, data: saved });
});

test('a new non-form Enter shortcut must preserve other entries', options, async t => {
  await held(t, keyboardApp(), keyboardApp('data.items=[];submit.click()'), approvedAdd);
  const { site, active, write, publish } = await fixture(t, keyboardApp());
  await write('state', 0, saved);
  assert.notEqual(await publish(enterSaves, undefined, undefined, { tasks: approvedAdd }), active);
  assert.deepEqual(await site.admin('state'), { revision: 1, data: saved });
});

test('non-form keyboard trials preserve the distinction from native submit', () => {
  const controls = form => [
    { kind: 'text', value: '', index: 0, row: -1, form, enter: true },
    { kind: 'button', label: 'Add', index: 1, row: -1, form }
  ];
  const plans = form => saveActions(controls(form), [], { rows: [], titles: ['Bread'] });
  const inferred = plans(null).filter(action => action.enterAt === 0);
  assert.ok(inferred.some(action => action.repeat));
  assert.ok(inferred.some(action => action.collision));
  assert.ok(inferred.every(action => action.optionalEnter));
  assert.ok(!plans(null).some(action => action.enterAt === undefined && action.optionalEnter));
  assert.ok(!plans(0).some(action => action.optionalEnter));
});

test('optional choices are checked when untouched and when explicitly cleared', options, async t => {
  const choice = (initial, beforeSave = '') =>
    list({
      onLoad: `
      const priority=document.createElement('select');priority.dataset.testid='priority';
      priority.innerHTML='<option value="">None</option><option value="high">High</option>';
      priority.value='${initial}';draft.after(priority);
    `,
      beforeSave
    });
  const approved = [
    { steps: [tasks[0].steps[0], { action: 'select', testId: 'priority', value: 'high' }, tasks[0].steps[2]] }
  ];
  for (const initial of ['', 'high']) {
    await held(t, choice(initial), choice(initial, 'if(!priority.value)data.items=[];'), approved);
  }
  const { site, active, write, publish } = await fixture(t, choice(''));
  await write('state', 0, saved);
  assert.notEqual(await publish(choice('') + '// restyle', undefined, undefined, { tasks: approved }), active);
  assert.deepEqual(await site.admin('state'), { revision: 1, data: saved });
});

test('a newly available action is checked both before and after reopening a tick', options, async t => {
  const app = point => `
    let {revision,data}=await(await fetch('/api/state')).json();
    const write=()=>fetch('/api/state',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({revision,data})});
    function reveal(){
      const button=document.createElement('button');button.textContent='Clear finished';
      button.onclick=()=>{data.items=[];write()};
      document.body.append(button);
    }
    for (const entry of data.items) {
      const row=document.createElement('li'),tick=document.createElement('input');
      tick.type='checkbox';tick.checked=entry.done;
      tick.onchange=async()=>{entry.done=tick.checked;await write();${point === 'now' ? 'reveal()' : ''}};
      row.append(entry.title,tick);document.body.append(row);
    }
    ${point === 'later' ? 'if(data.items.some(entry=>entry.done))reveal()' : ''}
  `;
  for (const point of ['now', 'later']) await held(t, app(''), app(point));
});

test('a new Show button must be read-only on the saved view and after reopening', options, async t => {
  const app = unsafe => `
    let {revision,data}=await(await fetch('/api/state')).json();
    const write=async()=>{
      const r=await fetch('/api/state',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({revision,data})});
      revision=(await r.json()).revision;
    };
    function reveal(stage){
      if (!data.items.some(item=>item.done)||document.querySelector('button'))return;
      const button=document.createElement('button');button.textContent='Show finished';
      button.onclick=()=>{
        if(stage==='${unsafe}'){data.items=[];write()}
        else document.body.dataset.finished='visible';
      };
      document.body.append(button);
    }
    for (const item of data.items) {
      const row=document.createElement('li'),tick=document.createElement('input');
      tick.type='checkbox';tick.checked=item.done;
      tick.onchange=async()=>{item.done=tick.checked;await write();reveal('now')};
      row.append(item.title,tick);document.body.append(row);
    }
    reveal('later');
  `;
  for (const unsafe of ['now', 'later']) await held(t, app(''), app(unsafe));
  const { site, active, write, publish } = await fixture(t, app(''));
  await write('state', 0, saved);
  assert.notEqual(await publish(app('') + '// restyle'), active);
  assert.deepEqual(await site.admin('state'), { revision: 1, data: saved });
});

// Bread has a Remove button. Soup must not acquire a different, untested
// Remove just because the new row has the same controls Soup used to have.
const rowsWithActions = (insert, reveal = 'false') => `
  document.body.innerHTML='<ul id="rows"></ul><input id="draft"><button id="submit">Add</button>';
  let {revision,data}=await(await fetch('/api/state')).json();
  async function save(){
    const r=await fetch('/api/state',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({revision,data})});
    revision=(await r.json()).revision;
    draw();
  }
  function draw(){
    rows.replaceChildren();
    for (const [i,item] of data.items.entries()) {
      const row=document.createElement('li'),tick=document.createElement('input');
      tick.type='checkbox';tick.checked=item.done;
      tick.onchange=()=>{item.done=tick.checked;save()};
      row.append(item.title,tick);
      const last=data.items.at(-1);
      const unsafe=item.note==='no salt'&&data.items.length>2&&(${reveal});
      if(item.title==='Bread'||unsafe){
        const erase=document.createElement('button');erase.textContent='Remove';
        erase.onclick=()=>{if(unsafe)data.items=[];else data.items.splice(i,1);save()};
        row.append(erase);
      }
      rows.append(row);
    }
  }
  submit.onclick=()=>{data.items.${insert}({title:draft.value,done:false});draft.value='';save()};
  draw();
`;

test('adding a row cannot disguise a newly revealed Remove on a saved row', options, async t => {
  for (const reveal of ["last.title!=='Bread'", "last.title==='Soup'"])
    await held(t, rowsWithActions('push'), rowsWithActions('push', reveal));
});

test(
  'adding before or after distinct row layouts preserves existing actions, including duplicate titles',
  options,
  async t => {
    for (const insert of ['push', 'unshift']) {
      const app = rowsWithActions(insert);
      const { site, active, write, publish } = await fixture(t, app);
      await write('state', 0, saved);
      assert.notEqual(await publish(app + '// restyle'), active);
      assert.deepEqual(await site.admin('state'), { revision: 1, data: saved });
    }
  }
);

for (const [view, data] of [
  ['empty placeholder', { items: [], theme: 'dark' }],
  ['collapsed list', saved]
]) {
  test('an add can replace a read-only ' + view + ' without changing any row actions', options, async t => {
    const app = `
      document.body.innerHTML='<ul id="rows"></ul><input id="draft"><button id="submit">Add</button>';
      let state=await(await fetch('/api/state')).json();
      const {data}=state;
      function draw(){
        rows.replaceChildren();
        const show=()=>{
          for(const item of data.items){
            const row=document.createElement('li');row.textContent=item.title;rows.append(row);
          }
        };
        if (${view === 'collapsed list'}) {
          const button=document.createElement('button');button.textContent='Show reminders';
          button.onclick=show;rows.append(button);
        } else if(data.items.length)show();
        else {
          const empty=document.createElement('li');empty.textContent='Nothing to do';rows.append(empty);
        }
      }
      submit.onclick=async()=>{
        data.items.push({title:draft.value});
        state=await(await fetch('/api/state',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({revision:state.revision,data})})).json();
        draft.value='';draw();
      };
      draw();
    `;
    const { site, active, write, publish } = await fixture(t, app);
    await write('state', 0, data);
    assert.notEqual(await publish(app + '// restyle'), active);
    assert.deepEqual(await site.admin('state'), { revision: 1, data });
  });
}

test('approved title collisions and untouched optional choices have separate trials', () => {
  const controls = [
    { kind: 'text', testId: 'title', value: '', index: 0, row: -1 },
    { kind: 'select-one', testId: 'priority', value: 'high', alternatives: ['', 'low'], index: 1, row: -1 },
    { kind: 'button', testId: 'add', label: 'Add', index: 2, row: -1 }
  ];
  const approved = [
    { steps: [tasks[0].steps[0], { action: 'select', testId: 'priority', value: 'low' }, tasks[0].steps[2]] }
  ];
  const trials = saveActions(controls, approved, { rows: [], titles: ['Coffee', 'Soup'] });
  assert.deepEqual(
    trials.filter(action => action.collision).map(action => action.supplied),
    ['Coffee', 'Soup']
  );
  const choices = trials.filter(action => action.optional).map(action => action.inputs[1]);
  assert.ok(choices.some(step => step.omit));
  assert.ok(choices.some(step => !step.omit && step.value === ''));
});

test('too many distinct saved titles cannot silently truncate the collision checks', () => {
  const controls = [
    { kind: 'text', value: '', index: 0, row: -1 },
    { kind: 'button', label: 'Add', index: 1, row: -1 }
  ];
  const rows = Array.from({ length: 257 }, (_, i) => ({ item: true, title: 0, canonicalWords: ['Task ' + i] }));
  assert.equal(saveActions(controls, [], { rows }), false);
  assert.equal(saveActions(controls, [], { rows: rows.slice(0, 50) }).filter(action => action.collision).length, 50);
  const trials = saveActions(controls, [], { rows: rows.slice(0, 1), titles: ['Task 0', 'Filtered out'] });
  assert.deepEqual(
    trials.filter(action => action.supplied).map(action => action.supplied),
    ['Task 0', 'Filtered out']
  );
  const views = Array.from({ length: 129 }, (_, i) => ({ kind: 'button', label: 'Show', row: -1, index: i + 2 }));
  const overflow = saveActions([...controls, ...views], [], {
    rows: [],
    get titles() {
      return assert.fail('Reject overflowing view and save combinations before planning title trials.');
    }
  });
  assert.equal(overflow, false);
});

test('a button rehearsed on one row cannot stand in for a new one on another row', () => {
  const tick = row => ({ kind: 'checkbox', row });
  const erase = row => ({ kind: 'button', label: 'Remove', row });
  const controls = [tick(0), erase(0), tick(1)];
  assert.equal(followUp([], [erase(0)], { kind: 'add' }), false);
  assert.equal(followUp([erase(0)], [], { kind: 'add' }), false);
  assert.equal(followUp(controls, [...controls, erase(1)], { kind: 'tick', row: 1 }), false);
  assert.equal(followUp(controls, [tick(0)], { kind: 'remove', row: 0 }), true);
  assert.equal(followUp(controls, [...controls, tick(2)], { kind: 'add' }), true);
  assert.equal(followUp(controls, [tick(0), erase(0), tick(1), erase(1)], { kind: 'add' }), false);
});
