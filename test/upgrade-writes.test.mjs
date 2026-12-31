import test from 'node:test';
import assert from 'node:assert/strict';
import { browserSetup } from '../lib/verification.mjs';
import { preservesUpgrade } from '../lib/server/upgrade-data.mjs';
import { compareAddFormat } from '../lib/server/upgrade-format.mjs';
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

test('only changed titles replay, with each original input and the actual value used for reopening', async () => {
  const inputs = ['tea', 'Trial 01234567', 'abcd1234 reminder for next week'];
  const formatted = ['Tea', inputs[1], inputs[2].slice(0, 24)];
  const action = { kind: 'add', repeat: true };
  const run =
    (titles, prior = false) =>
    async ({ format }) => {
      let data = reminders;
      for (const [i, title] of titles.entries()) {
        const step = format.supply({ ...action, supplied: prior ? 'different random input' : inputs[i] });
        assert.equal(step.supplied, inputs[i]);
        const edit = { kind: 'add', after: step.supplied };
        format.watch(edit);
        const next = { items: [...data.items, { title }] };
        if (!preservesUpgrade(data, next, 'save', edit)) return false;
        data = next;
      }
      assert.deepEqual(
        format.saved(inputs.slice(0, titles.length)),
        titles.map(title => title.trim())
      );
      return true;
    };
  const compare = (candidate, existing) => compareAddFormat({ action, sequence: [] }, run(candidate), existing);
  assert.equal(await compare(inputs, assert.fail), true);
  assert.equal(await compare(formatted, run(formatted, true)), true);
  const atSpace = formatted.with(2, 'Abcd1234 reminder ');
  assert.equal(await compare(atSpace, run(atSpace, true)), true);
  assert.equal(await compare(atSpace, run(atSpace.with(2, atSpace[2].trim()), true)), false);
  assert.equal(await compare(formatted, run(inputs, true)), false);
  assert.equal(await compare(formatted, run(formatted.slice(0, 2), true)), false);
  assert.equal(await compare(formatted, async () => false), false);
  assert.equal(await compare(['Other'], assert.fail), false);
  assert.equal(await compare(['t'], assert.fail), false);
});

test('a note cannot replace a title, or a different nested list explain a formatted add', async () => {
  const action = { kind: 'add', supplied: 'tea' };
  const before = { groups: [[], []] };
  const run =
    (index, record, title = 'Tea') =>
    async ({ format }) => {
      const edit = { kind: 'add', after: format.supply(action).supplied };
      format.watch(edit);
      const groups = before.groups.with(index, [{ title, notes: edit.after }]);
      return preservesUpgrade(before, { groups }, 'save', edit, record);
    };
  const trial = { action };
  const path = '/api/records/lists/a';
  assert.equal(preservesUpgrade([], [{ title: 'Wrong', notes: 'tea' }], 'save', { kind: 'add', after: 'tea' }), false);
  assert.equal(await compareAddFormat(trial, run(0, path, 'Wrong'), assert.fail), false);
  assert.equal(await compareAddFormat(trial, run(0, path), run(0, path)), true);
  assert.equal(await compareAddFormat(trial, run(0, path), run(1, path)), false);
  assert.equal(await compareAddFormat(trial, run(0, path), run(0, '/api/records/lists/b')), false);
});

test('a cancel followed by a formatted add still reopens only the committed value', async () => {
  const trial = { action: { kind: 'remove' }, cancel: true, sequence: [] };
  const run =
    supplied =>
    async ({ format }) => {
      format.watch(trial.action);
      const add = format.supply({ kind: 'add', supplied });
      const edit = { kind: 'add', after: add.supplied };
      format.watch(edit);
      assert.equal(edit.after, 'tea');
      assert.equal(preservesUpgrade([], ['Tea'], 'save', edit), true);
      assert.deepEqual(format.saved([edit.after]), ['Tea']);
      return true;
    };
  assert.equal(await compareAddFormat(trial, run('tea'), run('different')), true);
  assert.equal(await compareAddFormat(trial, run('tea'), async () => false), false);
});

test('only the same saved title and collection can explain a refusal after a formatted record add', async t => {
  const { write, publish, site } = await fixture(t);
  const data = reminders.items[0];
  await write('records/notes/original', 0, data);
  const action = { kind: 'add', repeat: true, supplied: 'tea' };
  const trial = { action, sequence: ['same-title'] };
  const results = [];
  await publish('// compare', async (_release, snapshot) => {
    const run = (collection, title, id) => async plan =>
      snapshot.rehearse(async copy => {
        const step = plan.format.supply(action);
        const edit = { kind: 'add', after: step.supplied };
        plan.format.watch(edit);
        const payload = JSON.stringify({ revision: 0, data: { title } });
        await copy.write('/api/records/' + collection + '/' + id, Buffer.from(payload), 'save', edit);
        plan.format.watch({ kind: 'add', after: plan.format.supply(action).supplied });
        if (plan.notice) return true;
        return plan.confirmRefusal(action, ['Already listed'], ['tea', 'tea'], trial.sequence);
      });
    for (const prior of [run('notes', 'Tea', 'a'), run('notes', 'tea', 'b'), run('other', 'Tea', 'c')]) {
      results.push(await compareAddFormat(trial, run('notes', 'Tea', 'new'), prior));
    }
    return true;
  });
  assert.deepEqual(results, [true, false, false]);
  assert.deepEqual(
    (await site.admin('records/notes')).items.map(row => row.data),
    [data]
  );
});

const formattedList = (expression, before = '') => `
  document.body.innerHTML='<ul id="rows"></ul><input id="draft" data-testid="title"><button id="submit" data-testid="add">Add</button>';
  let {revision,data}=await(await fetch('/api/state')).json();
  for(const entry of data.items) {
    const row=document.createElement('li');row.textContent=entry.title;rows.append(row);
  }
  submit.onclick=async()=>{
    ${before}
    data.items.push({title:${expression}});
    const saved=await fetch('/api/state',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({revision,data})});
    revision=(await saved.json()).revision;
    draft.value='';
  };
`;

test(
  'a restyle may keep capitalization and a title limit only when the previous app saved them too',
  options,
  async t => {
    const title = 'draft.value.length>24 ? draft.value.slice(0,24) : draft.value[0].toUpperCase()+draft.value.slice(1)';
    const live = formattedList(title);
    const { active, write, site, publish } = await fixture(t, live);
    await write('state', 0, reminders);
    const steps = [{ ...tasks[0].steps[0], value: 'tea' }, tasks[0].steps[1]];
    const check = app => publish(app, undefined, undefined, { tasks: [{ steps }] });
    await assert.rejects(check(formattedList(title.replace('0,24', '0,20'))), /saved data/);
    await assert.rejects(
      check(formattedList(title, 'if(draft.value.length>24)delete data.items[0].notes;')),
      /saved data/
    );
    assert.equal(site.current().hash, active);
    assert.notEqual(await check(live + '// restyle'), active);
    assert.deepEqual(await site.admin('state'), { revision: 1, data: reminders });
  }
);

test(
  'a new title cutoff or a destructive save on the prior app cannot supply formatting evidence',
  options,
  async t => {
    const trimmed = 'draft.value.slice(0,20)';
    for (const live of [
      formattedList('draft.value'),
      formattedList(trimmed, 'if(draft.value.length>20)data.items=[];')
    ]) {
      const { active, write, site, publish } = await fixture(t, live);
      await write('state', 0, reminders);
      await assert.rejects(
        publish(formattedList(trimmed) + '// restyle', undefined, undefined, { tasks }),
        /saved data/
      );
      assert.equal(site.current().hash, active);
      assert.deepEqual(await site.admin('state'), { revision: 1, data: reminders });
    }
  }
);
const reminderApp = ({
  extra = '',
  extraWrite = '',
  add = 'data.items.push({title:draft.value,done:false})',
  label = 'Add',
  tick = 'item.done=check.checked',
  remove = 'data.items.splice(i,1)'
} = {}) => `
  document.body.innerHTML='<ul id="rows"></ul><input id="draft" data-testid="title">${extra}<button id="submit" data-testid="add">${label}</button>';
  let {revision,data}=await(await fetch('/api/state')).json();
  let saves=0;
  const persist=async()=>{
    if(revision!==1+saves++)throw Error();
    const saved=await fetch('/api/state',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({revision,data})});
    revision=(await saved.json()).revision;
  };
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
    let {revision,data}=await(await fetch('/api/state')).json();
    for(const entry of data.items) {
      const row=document.createElement('li');row.textContent=entry.title;rows.append(row);
    }
    const persist=async()=>{revision=(await(await fetch('/api/state',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({revision,data})})).json()).revision};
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
    let {revision,data}=await(await fetch('/api/state')).json();
    let views=0;
    show.onclick=()=>{
      for(const entry of data.items) {
        const row=document.createElement('li');row.textContent=entry.title;rows.append(row);
      }
      if (++views>1){${extra}}
    };
    add.onclick=async()=>{
      data.items.push({title:draft.value});
      revision=(await(await fetch('/api/state',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({revision,data})})).json()).revision;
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
