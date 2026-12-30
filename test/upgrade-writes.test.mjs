import test from 'node:test';
import assert from 'node:assert/strict';
import { browserSetup } from '../lib/verification.mjs';
import { fixture } from './private-upgrade-fixture.mjs';

const available = process.env.PEYTON_REQUIRE_CHROME === '1' || (await browserSetup()).available;
const options = { timeout: 90000, skip: !available && 'Chrome is unavailable.' };

const reminders = {
  items: [
    { title: 'Laundry', done: false, due: 'Tuesday', notes: 'kept private' },
    { title: 'Pay rent', done: true, due: 'Friday', notes: 'other private note' }
  ]
};
const tasks = [
  {
    steps: [
      { action: 'fill', testId: 'title', value: 'Tea' },
      { action: 'click', testId: 'add' }
    ]
  }
];
const reminderApp = ({
  extra = '',
  extraWrite = '',
  add = 'data.items.push({title:draft.value,done:false})',
  label = 'Add',
  tick = 'item.done=check.checked',
  remove = 'data.items.splice(i,1)'
} = {}) => `
  document.body.innerHTML='<ul id="rows"></ul><input id="draft" data-testid="title">${extra}<button id="submit" data-testid="add">${label}</button>';
  const {revision,data}=await(await fetch('/api/state')).json();
  const persist=()=>{if(revision!==1)throw Error();return fetch('/api/state',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({revision,data})})};
  data.items.forEach((item,i)=>{
    const row=document.createElement('li'),check=document.createElement('input'),erase=document.createElement('button');
    check.type='checkbox';check.checked=item.done;
    check.onchange=()=>{${tick};persist()};
    erase.textContent='Remove';erase.onclick=()=>{${remove};persist()};
    row.append(item.title,check,erase);rows.append(row);
  });
  submit.onclick=()=>{${add};persist()};
  ${extraWrite ? 'backup.onclick=()=>{' + extraWrite + ';persist()};' : ''}
`;

for (const [name, changes, approved] of [
  ['an unmapped multi-field form', { extra: '<input id="due">', add: 'data.items=[{title:draft.value}]' }, []],
  [
    'a partially mapped form',
    {
      extra: '<input id="due" type="date" data-testid="due">',
      add: 'if(due.value)data.items=[];data.items.push({title:draft.value})'
    },
    tasks
  ],
  ['a custom save label', { label: 'Remember', add: 'data.items=[{title:draft.value}]' }, []],
  ['a tick that discards other rows', { tick: 'item.done=check.checked;data.items=[item]' }, tasks],
  ['a removal that clears the list', { remove: 'data.items=[]' }, tasks],
  ['a wrong second-row tick', { tick: 'data.items[0].done=!data.items[0].done' }, tasks],
  [
    'a second save button that loses private fields',
    {
      extra: '<button id="backup">Save again</button>',
      extraWrite: 'delete data.items[0].notes;data.items.push({title:draft.value})'
    },
    tasks
  ],
  ['an action attached to a link', { extra: '<a href="#" id="backup">Remove</a>', extraWrite: 'data.items=[]' }, tasks],
  ['an action attached to a span', { extra: '<span id="backup">Remove</span>', extraWrite: 'data.items=[]' }, tasks],
  [
    'a write behind a view button',
    { extra: '<button id="backup">Show summary</button>', extraWrite: 'if(!draft.value)return;data.items=[]' },
    tasks
  ],
  ['an unsupported action', { extra: '<button id="backup">Reconcile</button>', extraWrite: 'data.items=[]' }, tasks]
]) {
  test('private upgrade refuses ' + name, options, async t => {
    const { site, active, write, publish } = await fixture(t, reminderApp());
    await write('state', 0, reminders);
    await assert.rejects(
      publish(reminderApp(changes), undefined, undefined, { tasks: approved }),
      error => error.status === 409 && !error.displayReview && /saved data/.test(error.message)
    );
    assert.equal(site.current().hash, active);
    assert.deepEqual(await site.admin('state'), { revision: 1, data: reminders });
  });
}

test(
  'private upgrade rehearses a safe Remember, tick and removal separately on the same initial data',
  options,
  async t => {
    const { site, active, write, publish } = await fixture(t, reminderApp());
    await write('state', 0, reminders);
    const updated = await publish(reminderApp({ label: 'Remember' }));
    assert.notEqual(updated, active);
    assert.deepEqual(await site.admin('state'), { revision: 1, data: reminders });
  }
);

test('private upgrades exercise approved multi-field forms and a separate Enter handler', options, async t => {
  const app = enter => `
    document.body.innerHTML='<ul id="rows"></ul><form id="form"><input required id="draft" data-testid="title"><input required type="date" id="due" data-testid="due"><button data-testid="add">Add</button></form>';
    const {revision,data}=await(await fetch('/api/state')).json();
    for(const entry of data.items) {
      const row=document.createElement('li');row.textContent=entry.title;rows.append(row);
    }
    const persist=()=>fetch('/api/state',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({revision,data})});
    form.onsubmit=e=>{e.preventDefault();data.items.push({title:draft.value,due:due.value});persist()};
    ${enter}
  `;
  const approved = [
    { steps: [tasks[0].steps[0], { action: 'fill', testId: 'due', value: '2027-01-21' }, tasks[0].steps[1]] }
  ];
  const { site, active, write, publish } = await fixture(t, app(''));
  await write('state', 0, reminders);
  const check = script => publish(script, undefined, undefined, { tasks: approved });
  await assert.rejects(
    check(app("draft.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();data.items=[];persist()}}")),
    /saved data/
  );
  assert.equal(site.current().hash, active);
  const updated = await check(app('// safe'));
  assert.notEqual(updated, active);
  assert.deepEqual(await site.admin('state'), { revision: 1, data: reminders });
});

test('private upgrades require the chosen duplicate, including its undisplayed fields', options, async t => {
  const data = {
    items: reminders.items.map((item, index) => ({ ...item, id: 'note' + index, title: 'Laundry', done: false }))
  };
  const source = remove =>
    reminderApp({ remove }).replace('row.append(item.title', 'row.dataset.recordId=item.id;row.append(item.title');
  const { site, active, write, publish } = await fixture(t, source());
  await write('state', 0, data);
  for (const script of [reminderApp({ remove: 'data.items.splice(1-i,1)' }), source('data.items.splice(1-i,1)')]) {
    await assert.rejects(publish(script), /saved data/);
    assert.equal(site.current().hash, active);
  }
  assert.notEqual(await publish(source() + '// safe'), active);
  assert.deepEqual(await site.admin('state'), { revision: 1, data });
});

test('an archive must target the chosen record and preserve the other records', options, async t => {
  const source = target => `
    document.body.innerHTML='<h1>Notes</h1><ul id="rows"></ul>';
    const {items}=await(await fetch('/api/records/notes')).json();
    if(!items.length)rows.textContent='Nothing left';
    for(const item of items) {
      const row=document.createElement('li'),erase=document.createElement('button');
      row.dataset.recordId=item.id;erase.textContent='Remove';
      row.append(item.data.title,erase);rows.append(row);
      erase.onclick=()=>fetch('/api/records/notes/'+${target},{method:'DELETE',headers:{'content-type':'application/json'},body:JSON.stringify({revision:item.revision})});
    }
  `;
  const { site, active, write, publish } = await fixture(t, source('item.id'));
  const finalRecord = await fixture(t, source('item.id'));
  await finalRecord.write('records/notes/one', 0, reminders.items[0]);
  assert.notEqual(await finalRecord.publish(source('item.id') + '// archive last'), finalRecord.active);
  assert.equal((await finalRecord.site.admin('records/notes')).items.length, 1);
  await write('records/notes/one', 0, reminders.items[0]);
  await write('records/notes/two', 0, reminders.items[1]);
  await assert.rejects(publish(source('items[0].id')), /saved data/);
  assert.equal(site.current().hash, active);
  assert.notEqual(await publish(source('item.id') + '// safe'), active);
  assert.deepEqual(
    (await site.admin('records/notes')).items.map(r => r.data),
    reminders.items
  );
});

test('intentional title formatting still rehearses each tick and removal', options, async t => {
  const { site, active, write, publish } = await fixture(t, reminderApp());
  await write('state', 0, reminders);
  const updated = reminderApp().replace('row.append(item.title,', 'row.append(item.title.toUpperCase(),');
  await assert.rejects(
    publish(updated, undefined, undefined, { scope: 'sample', brief: 'Show titles in uppercase.' }),
    error => error.displayReview?.kind === 'format'
  );
  assert.equal(site.current().hash, active);
  assert.deepEqual(await site.admin('state'), { revision: 1, data: reminders });
});

test(
  'private upgrades rehearse prefilled edits and every enabled choice without losing hidden fields',
  options,
  async t => {
    const app = extra => `
    document.body.innerHTML='<ul id="rows"></ul>';
    const {revision,data}=await(await fetch('/api/state')).json();
    const persist=()=>fetch('/api/state',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({revision,data})});
    for(const entry of data.items) {
      const row=document.createElement('li'),title=document.createElement('input'),priority=document.createElement('select');
      title.value=entry.title;
      title.onchange=()=>{entry.title=title.value;persist()};
      priority.innerHTML='<option>Low</option><option>Medium</option><option>High</option>';
      priority.value=entry.priority;
      priority.onchange=()=>{entry.priority=priority.value;${extra};persist()};
      row.append(title,priority);rows.append(row);
    }
  `;
    const data = { items: [{ ...reminders.items[0], priority: 'Low' }] };
    const { site, active, write, publish } = await fixture(t, app(''));
    await write('state', 0, data);
    await assert.rejects(publish(app("if(entry.priority==='High')delete entry.notes")), /saved data/);
    assert.equal(site.current().hash, active);
    assert.notEqual(await publish(app('') + '// safe'), active);
    assert.deepEqual(await site.admin('state'), { revision: 1, data });
  }
);

test(
  'opening a list before a save form may move the same controls but cannot introduce another write',
  options,
  async t => {
    const app = extra => `
    document.body.innerHTML='<button id="show">Show reminders</button><ul id="rows"></ul><input id="draft"><button id="add">Add</button>';
    const {revision,data}=await(await fetch('/api/state')).json();
    let views=0;
    show.onclick=()=>{
      for(const entry of data.items) {
        const row=document.createElement('li');row.textContent=entry.title;rows.append(row);
      }
      if (++views>1){${extra}}
    };
    add.onclick=()=>{
      data.items.push({title:draft.value});
      fetch('/api/state',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({revision,data})});
    };
  `;
    const { site, active, write, publish } = await fixture(t, app(''));
    await write('state', 0, reminders);
    await assert.rejects(publish(app('add.before(add.cloneNode(true))')), /saved data/);
    assert.equal(site.current().hash, active);
    assert.notEqual(await publish(app('') + '// safe'), active);
    assert.deepEqual(await site.admin('state'), { revision: 1, data: reminders });
  }
);
