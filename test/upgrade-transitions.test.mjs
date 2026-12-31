import test from 'node:test';
import assert from 'node:assert/strict';
import { browserSetup } from '../lib/verification.mjs';
import { fixture } from './private-upgrade-fixture.mjs';
import { saveActions } from '../lib/server/upgrade-save.mjs';

const available = process.env.PEYTON_REQUIRE_CHROME === '1' || (await browserSetup()).available;
const options = { timeout: 120000, skip: !available && 'Chrome is unavailable.' };
const saved = { items: ['Socks', 'Hat'].map(title => ({ title, done: false, note: 'kept private' })) };
const app = ({
  tick = '',
  remove = '',
  guard = '',
  date = false,
  extra = '',
  filter = false,
  later = false,
  deferred = false,
  maxLength = 0,
  afterRow = '',
  total = false
} = {}) => `
  document.body.innerHTML='<ul id="rows"></ul><input id="draft" data-testid="title">${date ? '<input type="date" id="due" data-testid="due">' : ''}<button id="submit" data-testid="add">Add</button><div role="status" id="note"></div>';
  let {revision,data} = await (await fetch('/api/state')).json();
  if (${maxLength}) draft.maxLength=${maxLength};
  async function write(ticking = false) {
    const r=await fetch('/api/state',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({revision,data})});
    revision=(await r.json()).revision;
    if (!${deferred} && (!ticking || !${later})) draw();
  }
  function draw() {
    rows.replaceChildren();
    ${total ? "note.textContent=data.items.length+' saved'" : ''}
    for (const item of data.items) {
      const row=document.createElement('li'),check=document.createElement('input'),erase=document.createElement('button');
      check.type='checkbox';check.checked=item.done;
      check.onchange=async()=>{item.done=check.checked; await write(true);${tick}};
      erase.textContent='Remove';
      erase.onclick=async()=>{data.items.splice(data.items.indexOf(item),1); await write();${remove}};
      if (${filter} && item.done) row.hidden=true;
      row.append(item.title,check,erase);${afterRow}rows.append(row);
    }
    ${extra}
  }
  draw();
  submit.onclick=async()=>{${guard}
    data.items.push({title:draft.value, done:false});
    await write();draft.value='';
  };
`;

test('ordinary lists retain every title, tick and removal trial', () => {
  const controls = [
    { kind: 'text', value: '', index: 0, row: -1 },
    { kind: 'button', label: 'Add', index: 1, row: -1 }
  ];
  const rows = Array.from({ length: 50 }, (_, i) => ({ item: true, title: 0, canonicalWords: ['Task ' + i] }));
  const trials = saveActions(controls, [], { rows });
  let limited = false;
  assert.equal(
    saveActions(controls, [], { rows, titles: Array.from({ length: 300 }, (_, i) => 'Title ' + i) }, () => {
      limited = true;
    }),
    false
  );
  assert.equal(limited, true);
  assert.deepEqual(
    trials.filter(a => a.collision).map(a => a.supplied),
    rows.map(r => r.canonicalWords[0])
  );
  for (let i = 0; i < 16; i++)
    controls.push(
      { kind: 'checkbox', row: i, active: true, index: 2 + i * 2, value: false },
      { kind: 'button', label: 'Remove', row: i, index: 3 + i * 2 }
    );
  const plans = saveActions(controls, [], { rows: rows.slice(0, 16) });
  for (const kind of ['tick', 'remove']) assert.equal(plans.filter(action => action.kind === kind).length, 16);
});

test('a ninety-row list keeps every collision, tick and removal trial', () => {
  const rows = Array.from({ length: 90 }, (_, i) => ({ item: true, title: 0, canonicalWords: ['Entry ' + i] }));
  const fields = [
    { kind: 'text', value: '', index: 0, row: -1 },
    { kind: 'button', label: 'Add', index: 1, row: -1 },
    ...rows.flatMap((_, row) => [
      { kind: 'checkbox', row, active: true, index: 2 + row * 2, value: false },
      { kind: 'button', label: 'Remove', row, index: 3 + row * 2 }
    ])
  ];
  const plans = saveActions(fields, [], { rows });
  for (const kind of ['tick', 'remove'])
    assert.deepEqual(
      plans.filter(a => a.kind === kind).map(a => a.row),
      rows.map((_, i) => i)
    );
  assert.deepEqual(
    plans.filter(a => a.collision).map(a => a.supplied),
    rows.map(row => row.canonicalWords[0])
  );
});

test('a list exceeding the trial budget stays live with a private explanation', options, async t => {
  const { active, write, site, publish } = await fixture(t, app());
  const data = { items: Array.from({ length: 130 }, (_, i) => ({ title: 'Private item ' + i, done: false })) };
  await write('state', 0, data);
  await assert.rejects(
    publish(app() + '// layout'),
    error => error.status === 409 && /too many checks/.test(error.message) && !error.message.includes('Private item')
  );
  assert.equal(site.current().hash, active);
  assert.deepEqual(await site.admin('state'), { revision: 1, data });
});

for (const [label, change, count = 2] of [
  ['unticking the same item wipes the list', { tick: 'if(!item.done){data.items=[];await write()}' }],
  ['a third add drops the two earlier saves', { guard: 'if(data.items.length>=4)data.items=[];' }],
  ['a longer reminder is silently shortened', { guard: 'draft.value=draft.value.slice(0,20);' }],
  ['two removals leave stale data for the next add', { remove: 'if(data.items.length===1)data.items=[]' }, 3],
  ['tick forgets other rows before add', { tick: 'data.items=[item]' }],
  ['remove clears memory before add', { remove: 'data.items=[]' }],
  [
    'add, tick and remove leave the last add with stale data',
    {
      remove: 'if(data.items.some(item=>item.done) && data.items.length===2)data.items=[]'
    }
  ],
  [
    'ticking every row reveals an unchecked destructive action',
    {
      extra: `
    if(data.items.length && data.items.every(i=>i.done)){
      const clear=document.createElement('button');clear.textContent='Clear finished';
      clear.onclick=()=>{data.items=[];write()};document.body.append(clear);
    }
  `
    }
  ]
])
  test(label, options, async t => {
    const { site, active, write, publish } = await fixture(t, app());
    const data = count === 3 ? { items: [...saved.items, { title: 'Cardigan', done: false }] } : saved;
    await write('state', 0, data);
    await assert.rejects(
      publish(app(change)),
      e => e.status === 409 && /several changes/.test(e.message) && !e.message.includes('Socks')
    );
    assert.equal(site.current().hash, active);
    assert.deepEqual(await site.admin('state'), { revision: 1, data });
  });

for (const [name, settings] of [
  ['declared title length', { maxLength: 20 }],
  ['saved titles predating a shorter field', { maxLength: 4 }],
  ['row names on remove buttons', { afterRow: "erase.setAttribute('aria-label','Remove '+item.title);" }],
  ['redrawing only on reopening', { deferred: true }]
]) {
  test('multi-step checks respect ' + name, options, async t => {
    const source = app(settings);
    const { active, write, site, publish } = await fixture(t, source);
    const data = { items: [...saved.items, { title: 'Cardigan', done: false }] };
    await write('state', 0, data);
    assert.notEqual(await publish(source + '// restyle'), active);
    assert.deepEqual(await site.admin('state'), { revision: 1, data });
  });
}

test('a different action after an add cannot pass as a named remove button', options, async t => {
  const live = app({ afterRow: "erase.textContent='Remove '+item.title;" });
  const { active, write, site, publish } = await fixture(t, live);
  await write('state', 0, saved);
  const changed = live.replace("'Remove '+item.title", "item.note?'Remove '+item.title:'Remove all'");
  await assert.rejects(publish(changed), /saved data/);
  assert.equal(site.current().hash, active);
  assert.deepEqual(await site.admin('state'), { revision: 1, data: saved });
});

for (const [label, condition, enter] of [
  ['long reminder', 'draft.value.length>20', true],
  ['full list', 'data.items.length>=4', false]
]) {
  test('a third add can be refused under an existing visible rule for a ' + label, options, async t => {
    const source = guard => app({ guard }) + (enter ? "draft.onkeydown=e=>{if(e.key==='Enter')submit.click()};" : '');
    const guard = 'if(' + condition + "){note.textContent='Limit reached';return}";
    const { active, write, site, publish } = await fixture(t, source(guard));
    await write('state', 0, saved);
    await assert.rejects(publish(source(guard.replace("note.textContent='Limit reached';", ''))), /saved data/);
    await assert.rejects(publish(source(guard.replace('Limit reached', 'Something changed'))), /saved data/);
    assert.equal(site.current().hash, active);
    assert.notEqual(await publish(source(guard) + '// restyle'), active);
    assert.deepEqual(await site.admin('state'), { revision: 1, data: saved });
  });
}

test('a newly refused third add cannot stand in for a working save', options, async t => {
  const { active, write, site, publish } = await fixture(t, app());
  await write('state', 0, saved);
  const changed = app({ guard: "if(data.items.length>=4){note.textContent='Limit reached';return}" });
  await assert.rejects(publish(changed), /saved data/);
  assert.equal(site.current().hash, active);
  assert.deepEqual(await site.admin('state'), { revision: 1, data: saved });
});

for (const [label, css] of [
  ['page', 'li{height:320px}'],
  ['list panel', '#rows{height:145px;overflow:auto}li{height:110px}']
]) {
  test('multi-step checks keep the right rows after scrolling the ' + label, options, async t => {
    const source = app() + `document.head.innerHTML='<style>${css}</style>';`;
    const { active, write, site, publish } = await fixture(t, source);
    const data = { items: Array.from({ length: 4 }, (_, i) => ({ title: 'Entry ' + i, done: false })) };
    await write('state', 0, data);
    assert.notEqual(await publish(source + '// restyle'), active);
    assert.deepEqual(await site.admin('state'), { revision: 1, data });
  });
}

for (const timing of ['immediately', 'on the next save']) {
  test('adding after the only visible row disappears ' + timing, options, async t => {
    const { active, write, site, publish } = await fixture(t, app({ total: true }));
    const data = {
      items: [
        { title: 'Socks', done: true },
        { title: 'Hat', done: false }
      ]
    };
    await write('state', 0, data);
    const filtered = (afterRow = '') => app({ filter: true, total: true, later: timing !== 'immediately', afterRow });
    const ask = code =>
      publish(code, undefined, undefined, {
        scope: ['local', 'project', 'goal', 'tree'],
        brief: 'Hide finished reminders.'
      });
    // A genuinely new action revealed after removing the last visible row
    // and adding its replacement must still hold the update.
    const changed = filtered(`if(data.items.length===2 && !data.items.some(i=>i.title==='Hat')) {
      const clear=document.createElement('button');clear.textContent='Clear all';row.append(clear);
    }`);
    await assert.rejects(ask(changed), e => e.status === 409 && !e.displayReview && /several changes/.test(e.message));
    await assert.rejects(ask(filtered()), e => e.displayReview?.kind === 'filter');
    assert.equal(site.current().hash, active);
    assert.deepEqual(await site.admin('state'), { revision: 1, data });
  });
}

const duplicate = "if(data.items.some(i=>i.title===draft.value)){note.textContent='Already listed';return}";
test('cancelling removal must not erase the entry at the next save', options, async t => {
  const live = app().replace('erase.onclick=async()=>{', "erase.onclick=async()=>{if(!confirm('Remove?'))return;");
  const { active, write, site, publish } = await fixture(t, live);
  await write('state', 0, saved);
  const delayed = app().replace('1); await write();', "1);if(!confirm('Remove?'))return;await write();");
  await assert.rejects(publish(delayed), /cancelling a removal/);
  assert.equal(site.current().hash, active);
  assert.deepEqual(await site.admin('state'), { revision: 1, data: saved });
});

for (const [kind, listener, held] of [
  ['Enter to save', "if(e.key==='Enter')submit.click()", true],
  ['Escape to clear', "if(e.key==='Escape')draft.value=''", false]
]) {
  test('removing a listener for ' + kind, options, async t => {
    const live = app() + "draft.addEventListener('keydown',e=>{" + listener + '});';
    const { active, write, site, publish } = await fixture(t, live);
    await write('state', 0, saved);
    const result = publish(app());
    if (held) {
      await assert.rejects(result, /press Enter/);
      assert.equal(site.current().hash, active);
    } else assert.notEqual(await result, active);
    assert.deepEqual(await site.admin('state'), { revision: 1, data: saved });
  });
}

for (const [kind, script] of [
  [
    'locked',
    "const lock=()=>rows.querySelectorAll('input').forEach(check=>check.disabled=check.checked);new MutationObserver(lock).observe(rows,{childList:true});lock();"
  ],
  [
    'refused',
    "rows.addEventListener('change',e=>{if(!e.target.checked){e.target.checked=true;e.stopImmediatePropagation();note.textContent='Already complete'}},true);"
  ]
]) {
  test('undoing a tick can be ' + kind + ' only by an existing rule', options, async t => {
    for (const existing of [false, true]) {
      const live = app() + (existing ? script : '');
      const { active, write, site, publish } = await fixture(t, live);
      await write('state', 0, saved);
      const result = publish(app() + script + '// style');
      if (existing) assert.notEqual(await result, active);
      else {
        await assert.rejects(result, /saved data/);
        assert.equal(site.current().hash, active);
      }
      assert.deepEqual(await site.admin('state'), { revision: 1, data: saved });
    }
  });
}

test('cancelling removal must not change any entry, even on the last row', options, async t => {
  const prompt = guard => app().replace('erase.onclick=async()=>{', 'erase.onclick=async()=>{' + guard);
  const original = prompt("if(!confirm('Remove?'))return;");
  const { active, write, site, publish } = await fixture(t, original);
  await write('state', 0, saved);
  const ignored = prompt("if(!confirm('Remove?') && item.title!=='Hat')return;");
  await assert.rejects(publish(ignored), /saved data/);
  assert.equal(site.current().hash, active);
  assert.notEqual(await publish(original + '// restyle'), active);
  assert.deepEqual(await site.admin('state'), { revision: 1, data: saved });
});

test('a plain duplicate notice must be visible and match the live refusal', options, async t => {
  const live = app({ guard: duplicate }).replace('role="status"', '');
  const { active, write, site, publish } = await fixture(t, live);
  await write('state', 0, saved);
  await assert.rejects(publish(live.replace('id="note"', 'id="note" hidden')), /saved data/);
  await assert.rejects(publish(live.replace('Already listed', 'Something changed')), /saved data/);
  assert.notEqual(await publish(live + '// restyle'), active);
  assert.deepEqual(await site.admin('state'), { revision: 1, data: saved });
});

test('a new first-item prompt must not write after a confirmed last removal', options, async t => {
  const prompt = onClick =>
    app({
      total: true,
      extra: `
    document.getElementById('first')?.remove();
    if(!data.items.length){
      const b=document.createElement('button');b.id='first';b.textContent='Add your first item';
      b.onclick=()=>{${onClick}};document.body.append(b);
    }
  `
    }) +
    `rows.addEventListener('click',e=>{
    if(e.target.textContent==='Remove'&&!confirm('Remove?')) e.stopImmediatePropagation();
  },true)`;
  const live = prompt('draft.focus()');
  const { active, write, site, publish } = await fixture(t, live);
  const data = { items: saved.items.slice(0, 1) };
  await write('state', 0, data);
  await assert.rejects(publish(prompt("data.items.push({title:'Not requested'});write()")), /saved data/);
  assert.notEqual(await publish(live + '// restyle'), active);
  assert.deepEqual(await site.admin('state'), { revision: 1, data });
});

const required = "if(!due.value){note.textContent='Pick a date';return}";
const tasks = [
  {
    steps: [
      { action: 'fill', testId: 'title', value: 'Coat' },
      { action: 'fill', testId: 'due', value: '2027-01-21' },
      { action: 'click', testId: 'add' }
    ]
  }
];
for (const [name, guard, date] of [
  ['existing title', duplicate, false],
  ['missing date', required, true]
]) {
  test('refusing input for ' + name + ' needs the same visible rule in the current release', options, async t => {
    for (const sameRule of [false, true]) {
      const { active, write, site, publish } = await fixture(t, app({ date, guard: sameRule ? guard : '' }));
      await write('state', 0, saved);
      const result = publish(app({ date, guard }) + '// layout', undefined, undefined, { tasks: date ? tasks : [] });
      if (sameRule) assert.notEqual(await result, active);
      else await assert.rejects(result, /saved data/);
      assert.deepEqual(await site.admin('state'), { revision: 1, data: saved });
    }
  });
}

test('a saved title in the approved example still exercises two fresh adds', options, async t => {
  const live = app({ guard: duplicate });
  const { active, write, site, publish } = await fixture(t, live);
  await write('state', 0, saved);
  const approved = [{ steps: [{ ...tasks[0].steps[0], value: 'Socks' }, tasks[0].steps[2]] }];
  const check = source => publish(source, undefined, undefined, { tasks: approved });
  await assert.rejects(
    check(app({ guard: duplicate + 'if(data.items.length>2)data.items=[];' })),
    e => e.status === 409 && /several changes/.test(e.message)
  );
  assert.equal(site.current().hash, active);
  assert.notEqual(await check(live + '// layout'), active);
  assert.deepEqual(await site.admin('state'), { revision: 1, data: saved });
});

// Every version refuses titles present at load time. Only the rule for
// a duplicate of an item just added on this page varies between versions.
const recordsWithGuard = guard => `
  document.body.innerHTML='<ul id="rows"></ul><input id="draft"><button id="submit">Add</button><div id="note" role="status"></div>';
  const {items}=await(await fetch('/api/records/list')).json();
  const added=new Set();
  for(const {data} of items) {
    const row=document.createElement('li');row.textContent=data.title;rows.append(row);
  }
  submit.onclick=async()=>{
    const title=draft.value;
    if(items.some(item=>item.data.title===title)){note.textContent='Already listed';return}
    if(added.has(title)){${guard}}
    const r=await fetch('/api/records/list/'+crypto.randomUUID(),{
      method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({revision:0,data:{title}})
    });
    if(!r.ok)throw Error();
    added.add(title);draft.value='';
  };
`;
const refuseSecond = "note.textContent='Already listed';return";
for (const [label, before, after, accepted] of [
  ['keep an existing visible refusal', refuseSecond, refuseSecond, true],
  ['reject a new refusal', '', refuseSecond, false],
  ['reject a silent second add', refuseSecond, 'return', false]
]) {
  test('two adds of the same new record title ' + label, options, async t => {
    const { site, active, write, publish } = await fixture(t, recordsWithGuard(before));
    await write('records/list/one', 0, { title: 'Hat' });
    const original = await site.admin('records/list');
    const result = publish(recordsWithGuard(after) + '// layout');
    if (accepted) assert.notEqual(await result, active);
    else {
      await assert.rejects(result, e => e.status === 409 && /several changes/.test(e.message));
      assert.equal(site.current().hash, active);
    }
    assert.deepEqual(await site.admin('records/list'), original);
  });
}

test('two adds of the same new title must create separate records', options, async t => {
  const records = id => `
    document.body.innerHTML='<ul id="rows"></ul><input id="draft"><button id="submit">Add</button>';
    const {items}=await(await fetch('/api/records/list')).json();
    for(const {data} of items) {
      const row=document.createElement('li');row.textContent=data.title;rows.append(row);
    }
    submit.onclick=async()=>{
      const id=${id};
      const url='/api/records/list/'+id;
      const put=revision=>fetch(url,{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({revision,data:{title:draft.value}})});
      if((await put(0)).status===409)await put((await(await fetch(url)).json()).revision);
      draft.value='';
    };
  `;
  const safe = records('crypto.randomUUID()');
  const { site, active, write, publish } = await fixture(t, safe);
  await write('records/list/one', 0, { title: 'Hat' });
  const before = await site.admin('records/list');
  await assert.rejects(publish(records("draft.value.toLowerCase().replace(/[^a-z0-9]+/g,'-')")), /saved data/);
  assert.equal(site.current().hash, active);
  assert.notEqual(await publish(safe + '// layout'), active);
  assert.deepEqual(await site.admin('records/list'), before);
});
