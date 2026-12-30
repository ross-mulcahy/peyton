import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { preservesUpgrade } from '../lib/server/upgrade-data.mjs';
import { verifyPrivateUpgrade } from '../lib/server/private-upgrade.mjs';
import { initializeSite, openSite } from '../lib/hosted-app.mjs';
import { browserSetup } from '../lib/verification.mjs';
import { temporaryWorkspace } from './temporary-workspace.mjs';

const label = 'synthetic stored text';
const origin = 'https://private-test.invalid';
const reader = "const result=await (await fetch('/api/state')).json();document.body.textContent=result.data.label;";
const assets = script =>
  new Map([
    [
      '/index.html',
      {
        body: Buffer.from('<!doctype html><body>Opening…<script src="/app.js" type="module"></script></body>'),
        contentType: 'text/html'
      }
    ],
    ['/app.js', { body: Buffer.from(script), contentType: 'text/javascript' }]
  ]);
const request = (path, method = 'GET') => new Request('https://upgrade.invalid/api/' + path, { method });
async function fixture(t, original = reader) {
  const { dir, cleanup } = await temporaryWorkspace(t, 'peyton-private-upgrade-');
  const folder = join(dir, 'site');
  initializeSite(folder, origin);
  const site = openSite(folder);
  cleanup.defer(() => site.close());
  const latest = { id: 'new', journey: 'abc', tree: 'next' };
  const active = await site.publish(
    assets(original),
    site.pointer(),
    { ...latest, id: 'original', tree: 'initial' },
    async () => {}
  );
  assert.equal(typeof active, 'string');
  site.recordHealth(site.pointer(), site.protection(), { active, proved: active, status: 'healthy', confirmations: 2 });
  const { code } = await site.admin('session', {});
  const headers = { origin, 'content-type': 'application/json' };
  const login = await site
    .current()
    .handle(new Request(origin + '/api/unlock', { method: 'POST', headers, body: JSON.stringify({ code }) }));
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const write = async (path = 'state', revision = 0, data = { label }) => {
    const response = await site.current().handle(
      new Request(origin + '/api/' + path, {
        method: 'PUT',
        headers: { ...headers, cookie },
        body: JSON.stringify({ revision, data })
      })
    );
    assert.equal(response.status, 200);
  };
  const publish = (script, inspect = undefined, check = async () => {}, options = undefined) =>
    site.publish(assets(script), site.pointer(), latest, check, input =>
      verifyPrivateUpgrade(input, new AbortController().signal, inspect, options)
    );
  return { site, active, write, publish };
}

test('release and data restore together, including records, with a reversible snapshot and fresh revisions', async t => {
  const { site, active, write, publish } = await fixture(t);
  await write();
  await write('records/notes/one');
  const next = await publish(reader + '// upgrade', async () => true);
  await write('state', 1, { label: 'Later' });
  await write('records/notes/one', 1, { label: 'Later' });
  await write('records/notes/two', 0, { label: 'New' });
  const point = site.recoveryPoint();
  assert.equal(point.release, active);
  assert.equal(point.replacement, next);
  assert.doesNotMatch(JSON.stringify(point), /synthetic|Later/);
  assert.throws(() => site.restorePrivate('wrong'), /changed/);
  site.restorePrivate(point.id);
  assert.equal(site.current().hash, active);
  assert.equal(JSON.parse(site.pointer().tracking).id, 'original');
  assert.deepEqual(await site.admin('state'), { revision: 3, data: { label } });
  assert.deepEqual(
    (await site.admin('records/notes')).items.map(r => r.data),
    [{ label }]
  );
  assert.throws(() => site.restorePrivate(point.id), /changed/);
  const undo = site.recoveryPoint();
  assert.equal(undo.undo, true);
  site.restorePrivate(undo.id);
  assert.equal(site.current().hash, next);
  assert.deepEqual(await site.admin('state'), { revision: 4, data: { label: 'Later' } });
  assert.deepEqual(
    (await site.admin('records/notes')).items.map(r => r.data),
    [{ label: 'Later' }, { label: 'New' }]
  );
});

test(
  'compare visible reminders, including duplicates, and reopen lossless startup conversions privately',
  { timeout: 110000 },
  async t => {
    if (process.env.PEYTON_REQUIRE_CHROME !== '1' && !(await browserSetup()).available)
      return t.skip('Chrome is unavailable.');
    const read = "const state=await(await fetch('/api/state')).json();const data={...state.data};";
    const list = 'document.body.textContent=data.reminders.join(", ");';
    const { site, active, write, publish } = await fixture(t, read + list);
    const data = { reminders: ['Order fan', 'Repair pump', 'Repair pump'], theme: 'dark' };
    await write('state', 0, data);
    for (const bad of [
      'document.body.textContent=data.tasks?.join(", ")??"No reminders yet";',
      'document.body.textContent=data.reminders.slice(0,2).join(", ");',
      'document.body.textContent=data.reminders.map(x=>String(x.title)).join(", ");',
      list + 'document.body.append(" undefined");',
      list +
        `await fetch('/api/state',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({revision:state.revision,data:{items:[]}})});`
    ]) {
      await assert.rejects(publish(read + bad), /saved data/);
      assert.equal(site.current().hash, active);
      assert.equal(site.recoveryPoint(), null);
      assert.deepEqual(await site.admin('state'), { revision: 1, data });
    }
    await publish(
      read +
        list +
        'const a=document.createElement("aside");a.role="alert";a.textContent="Router offline";document.body.append(a);'
    );
    await publish(
      read +
        `
      if(!data.items) {
        data.items=data.reminders; delete data.reminders;
        const r=await fetch('/api/state',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({revision:state.revision,data})});
        if(!r.ok) throw Error();
      }
      document.body.textContent=data.items.join(", ");`
    );
    assert.deepEqual(await site.admin('state'), { revision: 1, data });
    assert.doesNotMatch(JSON.stringify(site.recoveryPoint()), /Repair pump/);
  }
);

test(
  'the previous private app still serves its data after an incompatible upgrade and a readable update can replace it',
  { timeout: 90000 },
  async t => {
    if (process.env.PEYTON_REQUIRE_CHROME !== '1' && !(await browserSetup()).available)
      return t.skip('Chrome is unavailable.');
    const { site, active, publish, write } = await fixture(t);
    await write();
    const before = site.pointer();
    await assert.rejects(
      publish("const result=await (await fetch('/api/state')).json();if(result.data) throw Error(result.data.label);"),
      error => {
        assert.doesNotMatch(error.stack, /synthetic stored text/);
        assert.equal(error.status, 409);
        assert.match(error.message, /saved data/i);
        return true;
      }
    );
    assert.deepEqual(site.pointer(), before);
    assert.equal(site.current().hash, active);
    assert.equal(site.protection().proved, active);
    assert.deepEqual(await site.admin('state'), { revision: 1, data: { label } });
    const good = await publish(reader + "document.body.prepend('Saved: ');");
    assert.notEqual(good, active);
    assert.equal(site.current().hash, good);
    assert.equal(site.pointer().previous, active);
    assert.doesNotMatch(JSON.stringify([site.pointer(), site.protection()]), /synthetic stored text/);
    assert.deepEqual(await site.admin('state'), { revision: 1, data: { label } });
  }
);

test('the disposable view exposes only saved state and records and closes after inspection', async t => {
  const { site, publish, write } = await fixture(t);
  await write();
  await write('state', 1, { label: 'second' });
  await write('records/notes/one');
  let sample;
  await publish(reader + '// snapshot', async (release, snapshot) => {
    const read = async path => (await snapshot.handle(request(path))).json();
    sample = {
      state: snapshot.state,
      collections: snapshot.collections,
      current: await read('state'),
      entries: await read('records/notes'),
      record: await read('records/notes/one'),
      denied: await Promise.all(
        [
          request('session'),
          request('probe'),
          request('members'),
          request('state?revision=1'),
          request('state', 'PUT'),
          request('records/notes/one', 'DELETE')
        ].map(async r => (await snapshot.handle(r)).ok)
      ),
      handle: snapshot.handle
    };
    return true;
  });
  assert.ok(sample);
  assert.equal(sample.state, true);
  assert.deepEqual(sample.collections, ['notes']);
  assert.deepEqual(sample.current, { revision: 2, data: { label: 'second' } });
  assert.equal(sample.record.data.label, label);
  assert.deepEqual(sample.entries.items, [sample.record]);
  assert.ok(sample.denied.every(value => !value));
  assert.equal((await sample.handle(request('state'))).ok, false);
  assert.equal((await site.admin('state')).revision, 2);
});

test('a concurrent save invalidates the upgrade proof under the final release lock', async t => {
  const { site, active, publish, write } = await fixture(t);
  await write('records/notes/one');
  let inspected = false;
  await assert.rejects(
    publish(
      reader + '// race',
      async () => {
        inspected = true;
        return true;
      },
      async () => {
        if (inspected) await write('records/notes/one', 1, { label: 'more recent' });
      }
    ),
    { retryDeployment: true }
  );
  assert.equal(site.current().hash, active);
  assert.equal((await site.admin('records/notes/one')).data.label, 'more recent');
});

test('the first save during an empty upgrade check is never skipped', async t => {
  const { site, active, publish, write } = await fixture(t);
  let checks = 0;
  await assert.rejects(
    publish(
      reader + '// first save',
      async () => true,
      async () => {
        if (++checks === 2) await write();
      }
    ),
    { retryDeployment: true }
  );
  assert.equal(site.current().hash, active);
  assert.equal((await site.admin('state')).revision, 1);
});

test('a failed private probe is retryable without exposing its exception or replacing the previous app', async t => {
  const { site, active, publish, write } = await fixture(t);
  await write();
  await assert.rejects(
    publish(reader + '// transient', async () => {
      throw Error(label);
    }),
    error => {
      assert.equal(error.retryDeployment, true);
      assert.doesNotMatch(error.stack + JSON.stringify(error), /synthetic stored text/);
      return true;
    }
  );
  assert.equal(site.current().hash, active);
});

test('a staged repair that passed synthetic health checks still needs to read the saved data', async t => {
  const { site, active, publish, write } = await fixture(t);
  await write();
  const prior = site.protection();
  site.recordHealth(site.pointer(), prior, { ...prior, failed: 'retired' });
  const replacement = reader + '// staged';
  assert.deepEqual(await publish(replacement), { staged: true });
  const health = site.protection();
  site.recordHealth(site.pointer(), health, {
    ...health,
    candidate: { ...health.candidate, state: 'passed', checkedAt: new Date().toISOString() }
  });
  const before = site.pointer();
  let called = false;
  await assert.rejects(
    publish(replacement, async (release, copy) => {
      called = copy.state && release.hash === health.candidate.release;
      return false;
    }),
    /saved data/
  );
  assert.equal(called, true);
  assert.deepEqual(site.pointer(), before);
  assert.equal(site.current().hash, active);
  assert.equal((await site.admin('state')).revision, 1);
});

test('the private upgrade copy retains all 5,000 entries and uses the original capacity', async t => {
  const { site, publish } = await fixture(t);
  // Seed the existing database directly. This checks that the trial does
  // not truncate at the smaller in-memory preview API's slot limit.
  const source = new DatabaseSync(join(site.dir, 'site.sqlite'));
  const hex = value => Buffer.from(value).toString('hex');
  try {
    source.exec('BEGIN');
    const insert = source.prepare(
      "INSERT INTO wp_peyton_records(workspace,slot,bucket,item_id,revision,archived,payload,write_tag) SELECT owner,?,?,?,1,0,?,'' FROM site WHERE id=1"
    );
    for (let i = 0; i < 5000; i++) {
      insert.run(i, hex('notes'), hex('item-' + i), Buffer.from(JSON.stringify({ index: i })).toString('base64'));
    }
    source.exec('COMMIT');
  } finally {
    source.close();
  }
  let counts, last;
  await publish(reader + '// capacity', async (_release, copy) => {
    counts = await (await copy.handle(request('records'))).json();
    last = await (await copy.handle(request('records/notes/item-4999'))).json();
    return true;
  });
  assert.deepEqual(counts, { schema: 1, used: 5000, capacity: 10000 });
  assert.equal(last.data.index, 4999);
});

test('conversion and save proofs preserve each field, its record, duplicate counts and list order', () => {
  const first = { title: 'Call Sam', done: true, due: 'Monday', notes: 'private' };
  const second = { title: 'Call Samantha', done: false, due: 'Friday', notes: 'hidden' };
  const data = { tasks: [first, second, second], theme: 'dark' };
  const more = { title: 'Tea' };
  assert.ok(preservesUpgrade(data, { items: data.tasks, theme: data.theme }, 'convert'));
  assert.ok(preservesUpgrade(data, { ...data, tasks: [more, ...data.tasks] }, 'save'));
  assert.ok(
    preservesUpgrade(data, { ...data, tasks: [{ ...first, title: 'Tea' }, second, second] }, 'save', {
      before: first.title,
      after: more.title
    })
  );
  for (const tasks of [
    [more],
    [first, second, more],
    [second, first, second],
    [{ ...first, done: false }, { ...second, done: true }, second],
    [{ ...first, due: second.due }, { ...second, due: first.due }, second],
    [{ ...first, notes: undefined }, second, second]
  ]) {
    assert.equal(preservesUpgrade(data, { ...data, tasks }, 'save'), false);
    assert.equal(preservesUpgrade(data, { theme: data.theme, items: tasks }, 'convert'), false);
  }
  assert.equal(preservesUpgrade({ ...data, opens: 2 }, { ...data, opens: 3 }, 'reopen'), true);
  assert.equal(preservesUpgrade({ ...data, opens: 2 }, { ...data, opens: 3 }, 'save'), false);
});

test(
  'open, add and reopen on the private copy, retaining saved controls and hidden fields',
  { timeout: 110000 },
  async t => {
    if (process.env.PEYTON_REQUIRE_CHROME !== '1' && !(await browserSetup()).available)
      return t.skip('Chrome is unavailable.');
    const source = (render = 'data.items', write = 'data.items.push({title:note.value})') => `
    document.body.innerHTML='<ul id="rows"></ul><input id="note" data-testid="note"><button id="add" data-testid="add">Add</button>';
    const {revision,data}=await(await fetch('/api/state')).json();
    for(const entry of ${render}){
      const row=document.createElement('li'),done=document.createElement('input'),priority=document.createElement('select');
      done.type='checkbox';done.checked=entry.done;
      priority.innerHTML='<option>Low</option><option>High</option>';priority.value=entry.priority||'Low';
      row.append(entry.title,done,priority);rows.append(row);
    }
    add.onclick=async()=>{${write};await fetch('/api/state',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({revision,data})})};
  `;
    const { site, active, write, publish } = await fixture(t, source());
    const data = {
      items: [
        { title: 'Call Sam', done: true, priority: 'High', notes: 'kept private' },
        { title: 'Call Samantha', done: false, priority: 'Low', notes: 'also private' }
      ]
    };
    await write('state', 0, data);
    const scope = ['local', 'project', 'goal', 'tree'];
    const check = (code, brief = 'Make the text larger.', approved = undefined) =>
      publish(code, undefined, undefined, { scope, brief, approved });
    for (const script of [
      source().replace('entry.done', 'entry.completed'),
      source().replace('entry.priority', 'entry.level'),
      source('data.items.slice(1)'),
      source('data.items.toReversed()'),
      source(undefined, 'data.items=[{title:note.value}]'),
      source(undefined, 'delete data.items[0].notes;data.items.push({title:note.value})')
    ]) {
      await assert.rejects(check(script), e => e.status === 409 && !e.displayReview && !e.message.includes('Call Sam'));
      assert.equal(site.current().hash, active);
      assert.deepEqual(await site.admin('state'), { revision: 1, data });
    }
    const filtered = source('data.items.filter(item=>!item.done)');
    const ask = (approved = undefined) => check(filtered, 'Hide completed items.', approved);
    let proposal;
    await assert.rejects(ask(), error => {
      assert.equal(error.displayReview.kind, 'filter');
      assert.doesNotMatch(JSON.stringify(error.displayReview), /Sam|private|High/);
      proposal = error.displayReview.proposal;
      return true;
    });
    assert.equal(site.current().hash, active);
    await write('state', 1, data);
    await assert.rejects(ask(proposal), error => {
      assert.notEqual(error.displayReview.proposal, proposal);
      proposal = error.displayReview.proposal;
      return true;
    });
    const updated = await ask(proposal);
    assert.equal(site.current().hash, updated);
    assert.deepEqual(await site.admin('state'), { revision: 2, data });
  }
);
