import test from 'node:test';
import assert from 'node:assert/strict';
import { browserSetup } from '../lib/verification.mjs';
import { inspectUpgrade } from '../lib/server/upgrade-browser.mjs';
const available = process.env.PEYTON_REQUIRE_CHROME === '1' || (await browserSetup()).available;
const options = { timeout: 120000, skip: !available && 'Chrome is unavailable.' };

const value = 'fixture content stays private';
const state = { revision: 2, data: { label: value } };
const record = { id: 'one', revision: 1, data: { title: value }, archived: false };
const payloads = new Map([
  ['/api/state', state],
  ['/api/records', { schema: 1, used: 1, capacity: 10000 }],
  ['/api/records/notes', { items: [record], next: null }],
  ['/api/records/notes/one', record]
]);

function release(source) {
  const file = (type, text) => [type, Buffer.from(text).toString('base64')];
  return {
    hash: 'candidate',
    files: new Map([
      [
        '/index.html',
        file(
          'text/html',
          '<!doctype html><meta charset="utf-8"><body>Notebook<script type="module" src="/app.js"></script>'
        )
      ],
      ['/app.js', file('text/javascript', source)]
    ])
  };
}

async function probe(source, expected, collections = [], stored = state) {
  const requests = [];
  const snapshot = {
    state: true,
    collections,
    async handle(request) {
      const url = new URL(request.url);
      requests.push(request.method + ' ' + url.origin + url.pathname + (url.search ? '?' : ''));
      return Response.json(url.pathname === '/api/state' ? stored : (payloads.get(url.pathname) ?? {}), {
        status: payloads.has(url.pathname) ? 200 : 404
      });
    }
  };
  const result = await inspectUpgrade(release(source), snapshot, new AbortController().signal);
  assert.equal(result, expected);
  assert.ok(
    requests.every(path =>
      /^GET https:\/\/upgrade\.invalid\/api\/(?:state|records(?:\/notes(?:\/one|\?)?)?)$/.test(path)
    )
  );
  if (expected) assert.ok(requests.includes('GET https://upgrade.invalid/api/state'));
}

const load = `
const response=await fetch('/api/state');
if (!response.ok) document.body.textContent='Sign in';
else {
  const state=await response.json();
`;
const render = 'document.body.textContent=state.data.label;';

test('an upgrade that only breaks on actual saved data is refused before switching', options, async () => {
  await probe(load + 'throw Error(state.data.label);}', false);
  await probe(load + render + '}', true);
});

test(
  'successful transport alone cannot prove that a private upgrade reads or displays saved data',
  options,
  async () => {
    for (const body of [
      '',
      'document.body.textContent=state.data.unknown || "No notes";',
      'document.body.textContent=state.data.label;document.body.hidden=true;',
      'document.body.textContent=state.data.label;document.body.setAttribute("role","alert");',
      'console.error(state.data.label);' + render
    ])
      await probe(load + body + '}', false);
  }
);

test(
  'each nonempty collection needs an active record read, not a count or an unrelated collection',
  options,
  async () => {
    const read = path => "const rows=await(await fetch('/api/records" + path + "')).json();";
    await probe(load + read('') + render + '}', false, ['notes']);
    await probe(
      load + read('/notes?limit=25') + 'document.body.textContent=state.data.label+rows.items[0].data.title;}',
      true,
      ['notes']
    );
    await probe(load + read('/notes/one') + 'document.body.textContent=state.data.label+rows.data.title;}', true, [
      'notes'
    ]);
    await probe(
      load + read('/notes') + 'document.body.textContent=state.data.label+rows.items[0].data.title;}',
      false,
      ['notes', 'tasks']
    );
  }
);

test('private compatibility checks reject writes, historical reads and external destinations', options, async () => {
  for (const call of [
    "fetch('/api/state',{method:'PUT',body:state.data.label})",
    "fetch('/api/state?revision=1')",
    "fetch('https://outside.invalid/')"
  ])
    await probe(load + render + 'await ' + call + '.catch(()=>{});}', false);
});

test('invisible restored text does not establish a usable upgrade', options, async () => {
  await probe(
    load +
      `document.body.innerHTML='<span style="opacity:0"></span>';document.querySelector('span').textContent=state.data.label;}`,
    false
  );
});

test(
  'the compatibility boundary returns no details from app output, snapshot errors or cancellation',
  options,
  async t => {
    let messages = 0;
    for (const key of ['log', 'info', 'warn', 'error', 'debug'])
      t.mock.method(console, key, () => {
        messages++;
      });
    await probe(load + 'console.log(state.data.label);throw Error(state.data.label);}', false);
    const broken = {
      state: true,
      collections: [],
      async handle() {
        throw Error(value);
      }
    };
    assert.equal(await inspectUpgrade(release(load + render + '}'), broken), false);
    await assert.rejects(
      inspectUpgrade(release(load + render + '}'), broken, AbortSignal.abort(Error(value))),
      error => error.message === 'Private compatibility check unavailable.'
    );
    assert.equal(messages, 0);
  }
);

test('compatible readers can parse the saved JSON as text and update a visible form field', options, async () => {
  await probe(
    `const state=JSON.parse(await(await fetch('/api/state')).text());
  document.body.innerHTML='<input><div role="alert"></div>';
  document.querySelector('input').value=state.data.label;`,
    true
  );
});

test('a caught restore error under a visible heading cannot prove a successful upgrade', options, async () => {
  await probe(
    load +
      `try { JSON.parse(state.data.label); } catch {
      document.body.innerHTML='<h1>Notebook</h1><p>Could not load notes</p>';
    }}`,
    false
  );
});

test('discarding existing content and reporting no saved data cannot pass', options, async () => {
  await probe(load + `if(state.data.label) document.body.innerHTML='<h1>Notebook</h1><p>No saved data</p>';}`, false);
});

for (const style of ['left:200vw', 'top:200vh']) {
  test('a restored value entirely outside the viewport is not a visible result · ' + style, options, async () => {
    await probe(
      load +
        `
      const field=document.createElement('span');
      field.style.cssText='position:fixed;${style}';
      field.textContent=state.data.label;
      document.body.append(field);
    }`,
      false
    );
  });
}

test('ordinary saved messages and genuinely empty lists can still be displayed', options, async () => {
  await probe(
    load +
      `document.body.innerHTML='<h1>Notebook</h1><p></p>'; document.querySelector('p').textContent=state.data.label;}`,
    true,
    [],
    { revision: 1, data: { label: 'Could not load notes' } }
  );
  await probe(
    load + `if (!state.data.items.length) document.body.innerHTML='<h1>Notebook</h1><p>No saved data</p>';}`,
    true,
    [],
    { revision: 1, data: { items: [] } }
  );
});
