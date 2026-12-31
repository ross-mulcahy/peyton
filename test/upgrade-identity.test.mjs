import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { browserSetup } from '../lib/verification.mjs';
import { preservesUpgrade, targetsRecord } from '../lib/server/upgrade-data.mjs';
import { proveOrder } from '../lib/server/upgrade-order.mjs';
import { fixture } from './private-upgrade-fixture.mjs';

const available = process.env.PEYTON_REQUIRE_CHROME === '1' || (await browserSetup()).available;
const options = { timeout: 90000, skip: !available && 'Chrome is unavailable.' };
const tasks = ['First note', 'Second note'].map(notes => ({ title: 'Walk dog', done: false, notes }));
const entry = ({ title }) => ({ item: true, title: 0, words: [title], canonicalWords: [title], checks: [false] });
const render = (tasks, show) =>
  proveOrder({ rows: tasks.map(entry) }, transform => {
    const { data } = transform('/api/state', { data: { tasks } });
    return { rows: show(data.tasks).map(entry) };
  });

test('a position cannot disambiguate a partial list, another collection or a different ordering', async () => {
  const other = { title: 'Read book', done: false };
  const remove = (data, items, order) =>
    preservesUpgrade(data, { ...data, tasks: data.tasks.slice(1) }, 'save', {
      kind: 'remove',
      item: items[0],
      row: 0,
      items,
      order,
      id: null
    });
  const items = tasks.map(entry);
  const order = await render(tasks, list => list);
  assert.equal(remove({ tasks }, items, order), true);
  assert.equal(remove({ tasks }, items), false);
  assert.equal(remove({ tasks: tasks.slice(0, 1) }, items, null), false);
  assert.equal(remove({ tasks }, items, [order[0], order[0]]), false);
  assert.equal(remove({ tasks }, items, await render(tasks, list => list.reverse())), false);
  assert.equal(remove({ tasks }, items.slice(0, 1), order.slice(0, 1)), false);
  assert.equal(remove({ tasks, another: [tasks[1]] }, items, order), false);
  const mixed = [...tasks, other];
  assert.equal(remove({ tasks: mixed }, [items[0], entry(other), items[1]], await render(mixed, list => list)), false);
});

test('one visible candidate per storage source still leaves a mixed duplicate list ambiguous', async () => {
  const rows = tasks.map(entry);
  const id = 'a';
  const order = await proveOrder({ rows }, transform => {
    const state = transform('/api/state', { data: { tasks: [tasks[0]] } });
    const record = transform('/api/records/notes/a', { id, data: tasks[1] });
    return { rows: [entry(state.data.tasks[0]), entry(record.data)] };
  });
  assert.equal(order, null);
  const edit = { kind: 'remove', item: rows[0], row: 0, items: rows, id: null, order };
  const bucket = Buffer.from('notes').toString('hex');
  const payload = Buffer.from(JSON.stringify(tasks[1])).toString('base64');
  const records = [{ bucket, item_id: Buffer.from(id).toString('hex'), payload }];
  assert.equal(targetsRecord(records, edit, bucket, id), false);
});

test('evidence must survive both marker orders and must not alter stored labels', async () => {
  const saved = structuredClone(tasks);
  assert.equal(await render(tasks, list => list.sort((a, b) => a.title.localeCompare(b.title))), null);
  assert.equal(await render(tasks, list => list.slice(1)), null);
  assert.equal(await render(tasks, list => [list[0], list[0]]), null);
  assert.equal(await render(tasks, () => saved), null);
  assert.equal(await render(tasks.slice(0, 1), assert.fail), undefined);
  assert.deepEqual(tasks, saved);
});

test('same-titled tasks must tick and remove the selected row while preserving both hidden notes', options, async t => {
  const script = (index, reverse = false) => `
    let {revision,data} = await (await fetch('/api/state')).json();
    const save = async () => {
      const response=await fetch('/api/state',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({revision,data})});
      revision=(await response.json()).revision;
    };
    data.tasks${reverse ? '.slice().reverse()' : ''}.forEach((entry,i)=>{
      const row=document.createElement('li'),tick=document.createElement('input'),erase=document.createElement('button');
      tick.type='checkbox';tick.checked=entry.done;
      tick.onchange=()=>{data.tasks[${index}].done=tick.checked;save()};
      erase.textContent='Remove';erase.onclick=()=>{data.tasks.splice(${index},1);save()};
      row.append(entry.title,tick,erase);document.body.append(row);
    });
  `;
  const { site, write, publish, active } = await fixture(t, script('i'));
  await write('state', 0, { tasks });
  await assert.rejects(publish(script('1-i')), /saved data/);
  await assert.rejects(publish(script('i', true)), /saved data/);
  assert.equal(site.current().hash, active);
  const forward = await publish(script('i') + '// restyle');
  assert.notEqual(forward, active);
  assert.notEqual(await publish(script('1-i', true)), forward);
  assert.deepEqual(await site.admin('state'), { revision: 1, data: { tasks } });
});

test('same-titled records use observed order and cannot claim another row’s identity', options, async t => {
  const script = (target, claim = '', reverse = false) => `
    const {items}=await (await fetch('/api/records/notes')).json();
    items${reverse ? '.slice().reverse()' : ''}.forEach((entry,i)=>{
      const row=document.createElement('li'),erase=document.createElement('button');
      ${claim}
      erase.textContent='Remove';
      erase.onclick=()=>fetch('/api/records/notes/'+items[${target}].id,{
        method:'DELETE',headers:{'content-type':'application/json'},body:JSON.stringify({revision:entry.revision})
      });
      row.append(entry.data.title,erase);document.body.append(row);
    });
  `;
  const { site, write, publish, active } = await fixture(t, script('i'));
  // Insertion order differs from the records API and includes an archived duplicate.
  await write('records/notes/c', 0, tasks[1]);
  await write('records/notes/b', 0, tasks[0]);
  await write('records/notes/a', 0, tasks[0]);
  const db = new DatabaseSync(join(site.dir, 'site.sqlite'));
  try {
    db.prepare('UPDATE wp_peyton_records SET archived=1 WHERE item_id=?').run(Buffer.from('b').toString('hex'));
  } finally {
    db.close();
  }
  const visible = await site.admin('records/notes');
  const archived = await site.admin('records/notes?archived=1');
  assert.deepEqual(
    visible.items.map(row => row.id),
    ['a', 'c']
  );
  assert.deepEqual(
    archived.items.map(row => row.id),
    ['b']
  );
  await assert.rejects(publish(script('1-i')), /saved data/);
  await assert.rejects(publish(script('1-i', 'row.dataset.recordId=items[1-i].id;')), /saved data/);
  await assert.rejects(publish(script('i', 'row.dataset.recordId=items[i].id;', true)), /saved data/);
  assert.equal(site.current().hash, active);
  const forward = await publish(script('i') + '// restyle');
  assert.notEqual(forward, active);
  assert.notEqual(await publish(script('1-i', '', true)), forward);
  assert.deepEqual(await site.admin('records/notes'), visible);
  assert.deepEqual(await site.admin('records/notes?archived=1'), archived);
});
