import assert from 'node:assert/strict';
import test from 'node:test';
import { browserSetup } from '../lib/verification.mjs';
import { fixture, reader } from './private-upgrade-fixture.mjs';

const original = { entries: [{ title: 'Flowers', notes: 'private garden' }] };
const app = (extra, atomic = '') => `
  document.body.innerHTML='<ol id="list"></ol><input id="entry"><button id="submit">Add</button>';
  let {revision,data}=await(await fetch('/api/state')).json();
  function draw(){
    list.replaceChildren(...data.entries.map(({title})=>{
      const li=document.createElement('li');li.textContent=title;return li;
    }));
  }
  const save=async()=>{
    const r=await fetch('/api/state',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({revision,data})});
    if(!r.ok)throw Error('refused');
    revision=(await r.json()).revision;
  };
  submit.onclick=async()=>{
    data.entries.push({title:entry.value});
    ${atomic}
    await save();
    ${extra}
    entry.value='';draw();
  };
  draw();
`;

test(
  'an add can save its count together or separately without changing any saved item',
  { timeout: 90000 },
  async t => {
    if (process.env.PEYTON_REQUIRE_CHROME !== '1' && !(await browserSetup()).available)
      return t.skip('Chrome is unavailable.');
    const { site, active, write, publish } = await fixture(t, app(''));
    await write('state', 0, original);
    const increment = 'data.adds=(data.adds||0)+1;';
    const count = increment + 'await save();';
    for (const script of [app('delete data.entries[0].notes;' + count), app(count + count), app(count, increment)]) {
      await assert.rejects(publish(script), e => e.status === 409 && !e.displayReview && /saved data/.test(e.message));
      assert.equal(site.current().hash, active);
    }
    const separate = await publish(app(count));
    assert.notEqual(separate, active);
    assert.notEqual(await publish(app('', increment)), separate);
    assert.deepEqual(await site.admin('state'), { revision: 1, data: original });
  }
);

const available = process.env.PEYTON_REQUIRE_CHROME === '1' || (await browserSetup()).available;
const options = { timeout: 90000, skip: !available && 'Chrome is unavailable.' };

test('a double click on Add isolates the ordinary save but still catches a second action', options, async t => {
  const button = action =>
    app('') +
    `
    const add=submit.onclick;
    submit.onclick=()=>{if(entry.value){add();entry.value=''}};
    submit.ondblclick=e=>{if(e.isTrusted){${action}}};
  `;
  const safe = button('e.preventDefault()');
  const { site, active, write, publish } = await fixture(t, safe);
  await write('state', 0, original);
  await assert.rejects(publish(button("data.entries=[];entry.value='Replacement';submit.click()")), /saved data/);
  assert.equal(site.current().hash, active);
  assert.notEqual(await publish(safe + '// layout'), active);
  assert.deepEqual(await site.admin('state'), { revision: 1, data: original });
});

for (const delegated of [false, true]) {
  const name = delegated ? 'a separate label with delegated saves' : 'a wrapping label with direct saves';
  test(name + ' permits the normal tick but no additional click or double-click writes', options, async t => {
    const field = '<input id="tick" type="checkbox">';
    const labeled = (unsafe = '') => `
      document.body.innerHTML='<ul id="rows"><li>${delegated ? field : ''}<label id="label" ${delegated ? 'for="tick"' : ''}>${delegated ? '' : field}<span id="caption"></span></label></li></ul>';
      let {revision,data}=await(await fetch('/api/state')).json();
      caption.textContent=data.entries[0].title;tick.checked=data.entries[0].done;
      async function save(){
        const r=await fetch('/api/state',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({revision,data})});
        revision=(await r.json()).revision;
      }
      ${delegated ? 'rows' : 'tick'}.onchange=()=>{data.entries[0].done=tick.checked;save()};
      const owner=${delegated ? 'rows' : 'label'};
      owner.onclick=owner.ondblclick=e=>{
        const hit=e.target===caption && e.type==='${unsafe}';
        const box=e.target===tick && e.type==='dblclick' && '${unsafe}'==='box';
        if(e.isTrusted && !e.defaultPrevented && (hit || box)) {data.entries=[];save()}
        else owner.dataset.menu='closed';
      };
    `;
    const { site, active, write, publish } = await fixture(t, labeled());
    const saved = { entries: [{ ...original.entries[0], done: false }] };
    await write('state', 0, saved);
    for (const event of delegated ? ['click', 'dblclick', 'box'] : ['click', 'dblclick']) {
      await assert.rejects(publish(labeled(event)), /saved data/);
      assert.equal(site.current().hash, active);
    }
    assert.notEqual(await publish(labeled() + '// layout'), active);
    assert.deepEqual(await site.admin('state'), { revision: 1, data: saved });
  });
}

test('an atomic tally consumes exactly one increment per inserted item', async t => {
  const { site, write, publish } = await fixture(t);
  const data = { ...original, adds: 3, credits: 5 };
  await write('state', 0, data);
  const added = { ...data, entries: [...data.entries, { title: 'Peas' }], adds: 4 };
  const edit = { kind: 'add', after: 'Peas' };
  await publish(reader + '// atomic counter', async (_release, snapshot) => {
    await snapshot.rehearse(async copy => {
      const put = (revision, data, counter = false) =>
        copy.write('/api/state', Buffer.from(JSON.stringify({ revision, data })), 'save', edit, 'PUT', counter);
      for (const invalid of [
        { ...data, adds: 4 },
        { ...added, adds: 5 },
        { ...added, addCount: 1 },
        { ...added, credits: 6 },
        { ...added, entries: [{ title: 'Flowers' }, { title: 'Peas' }] }
      ])
        await assert.rejects(put(1, invalid), { retryDeployment: true });
      await put(1, added);
      await assert.rejects(put(2, { ...added, adds: 5 }, true), { retryDeployment: true });
      const twice = { ...added, entries: [...added.entries, { title: 'Peas' }], adds: 5 };
      await put(2, twice);
      const saved = await copy.handle(new Request('https://upgrade.invalid/api/state'));
      assert.deepEqual(await saved.json(), { revision: 3, data: twice });
    });
    return true;
  });
  assert.deepEqual(await site.admin('state'), { revision: 1, data });
});

test('a first state write in a records app also consumes the atomic increment', async t => {
  const { write, publish } = await fixture(t);
  await write('records/notes/one', 0, original.entries[0]);
  const edit = { kind: 'add', after: 'Peas' };
  await publish(reader + '// first state', async (_release, snapshot) => {
    await snapshot.rehearse(async copy => {
      const put = (revision, adds, counter = false) =>
        copy.write(
          '/api/state',
          Buffer.from(JSON.stringify({ revision, data: { entries: [{ title: 'Peas' }], adds } })),
          'save',
          edit,
          'PUT',
          counter
        );
      await assert.rejects(put(0, 2), { retryDeployment: true });
      await put(0, 1);
      await assert.rejects(put(1, 2, true), { retryDeployment: true });
    });
    return true;
  });
});

test('the counter may advance once on the same action and revision only', async t => {
  const { site, write, publish } = await fixture(t);
  const data = { ...original, addCount: 7, credits: 3 };
  await write('state', 0, data);
  const added = { ...data, entries: [...data.entries, { title: 'Peas' }] };
  const edit = { kind: 'add', after: 'Peas' };
  const results = [];
  await publish(reader + '// counter checks', async (_release, snapshot) => {
    const counted = { ...added, addCount: 8 };
    for (const [action, revision, next] of [
      [edit, 2, counted],
      [{ ...edit }, 2, counted],
      [edit, 1, counted],
      [edit, 2, { ...added, addCount: 9 }],
      [edit, 2, { ...added, credits: 4 }],
      [edit, 2, { ...data, addCount: 8 }]
    ]) {
      await snapshot.rehearse(async copy => {
        const put = (revision, data, change, counter) =>
          copy.write('/api/state', Buffer.from(JSON.stringify({ revision, data })), 'save', change, 'PUT', counter);
        await assert.rejects(put(1, { ...data, addCount: 8 }, edit, true), { retryDeployment: true });
        await put(1, added, edit, false);
        const accepted = await put(revision, next, action, true).then(
          () => true,
          error => {
            if (!error.retryDeployment) throw error;
            return false;
          }
        );
        if (accepted) await assert.rejects(put(3, { ...added, addCount: 9 }, edit, true), { retryDeployment: true });
        const saved = await copy.handle(new Request('https://upgrade.invalid/api/state'));
        results.push({ accepted, ...(await saved.json()) });
      });
    }
    return true;
  });
  assert.deepEqual(results[0], { accepted: true, revision: 3, data: { ...added, addCount: 8 } });
  for (const result of results.slice(1)) assert.deepEqual(result, { accepted: false, revision: 2, data: added });
  assert.deepEqual(await site.admin('state'), { revision: 1, data });
});

const renameApp = mode => `
  document.body.innerHTML='<ul id="rows"></ul>';
  let {revision,data}=await(await fetch('/api/state')).json();
  function draw(){
    rows.replaceChildren();
    for(const entry of data.entries){
      const row=document.createElement('li');row.textContent=entry.title;rows.append(row);
    }
  }
  draw();
  if('${mode}'!=='none')rows.ondblclick=e=>{
    if(!e.target.matches('li'))return;
    const i=Array.from(rows.children).indexOf(e.target);
    const editor=document.createElement('input');editor.value=data.entries[i].title;
    if('${mode}'==='extra')e.target.append(editor.cloneNode());
    e.target.append(editor);
    if('${mode}'==='inactive')return;
    editor.onkeydown=async ev=>{
      if(ev.key!=='Enter')return;
      data.entries['${mode}'==='other'?1-i:i].title=editor.value;
      if('${mode}'==='erase')delete data.entries[i].notes;
      const r=await fetch('/api/state',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({revision,data})});
      revision=(await r.json()).revision;draw();
    };
  };
`;

test('a double-click rename can introduce a read-only field on a static list', options, async t => {
  const { site, active, write, publish } = await fixture(t, renameApp('none'));
  await write('state', 0, original);
  assert.notEqual(await publish(renameApp('inactive')), active);
  assert.deepEqual(await site.admin('state'), { revision: 1, data: original });
});

test('a double-click rename may open an inactive field but cannot expose extra actions', options, async t => {
  const script = renameApp('inactive');
  const { site, active, write, publish } = await fixture(t, script);
  await write('state', 0, original);
  await assert.rejects(publish(renameApp('extra')), /saved data/);
  assert.equal(site.current().hash, active);
  assert.notEqual(await publish(script + '// layout'), active);
  assert.deepEqual(await site.admin('state'), { revision: 1, data: original });
});

test('a double-click rename must still save the intended duplicate and preserve hidden fields', options, async t => {
  const saved = { entries: [original.entries[0], { title: 'Flowers', notes: 'second garden' }] };
  const script = renameApp('save');
  const { site, active, write, publish } = await fixture(t, script);
  await write('state', 0, saved);
  for (const mode of ['inactive', 'other', 'erase']) {
    await assert.rejects(publish(renameApp(mode)), /saved data/);
    assert.equal(site.current().hash, active);
  }
  assert.notEqual(await publish(script + '// layout'), active);
  assert.deepEqual(await site.admin('state'), { revision: 1, data: saved });
});

test('Add your first note after a removal must be read-only', options, async t => {
  const notes = unsafe => `
    document.body.innerHTML='<main id="notes"></main>';
    let {revision,data}=await(await fetch('/api/state')).json();
    async function save(){
      const r=await fetch('/api/state',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({revision,data})});
      revision=(await r.json()).revision;draw();
    }
    function draw(){
      notes.replaceChildren();
      const button=document.createElement('button');
      if(!data.entries.length){
        button.textContent='Add your first note';
        button.onclick=()=>{${unsafe ? "data.entries.push({title:'Unwanted'});save()" : "button.dataset.open='true'"}};
        notes.append(button);
      }else{
        const row=document.createElement('li');
        button.textContent='Remove';button.onclick=()=>{data.entries.pop();save()};
        row.append(data.entries[0].title,button);notes.append(row);
      }
    }
    draw();
  `;
  const { site, active, write, publish } = await fixture(t, notes(false));
  await write('state', 0, original);
  await assert.rejects(publish(notes(true)), /saved data/);
  assert.equal(site.current().hash, active);
  assert.notEqual(await publish(notes(false) + '// layout'), active);
  assert.deepEqual(await site.admin('state'), { revision: 1, data: original });
});
