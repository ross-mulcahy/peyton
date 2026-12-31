import test from 'node:test';
import assert from 'node:assert/strict';
import { privateConflicts } from '../lib/browser-conflicts.mjs';
import { privateCheckHost } from '../lib/goal-deployment.mjs';
import { runBrowserChecks } from '../lib/browser-verification.mjs';
import { customerProfile, outcomeCheck } from '../lib/customer-outcome.mjs';
import { browserSetup } from '../lib/verification.mjs';

const origin = 'https://check.invalid';
const url = origin + '/api/state';

test('private conflict evidence requires a real rejected revision, a changed warning, fresh read and retained draft', async () => {
  const unrelatedStatuses = {
    changed: 'Changed.',
    success: 'Saved with no conflicts.',
    negated: 'Saved. There are no outdated entries.',
    nothing: 'Saved. Nothing is out of date.',
    failure: 'Nothing was saved in another tab.',
    failureOnly: 'Not saved in another tab.',
    missing: 'Nothing was saved because another editor is offline.',
    label: 'Another tab: nothing was saved there.',
    instruction: 'Another tab: save this note there.',
    aside: "Someone else – your partner, perhaps – didn't change this note.",
    noEditor: 'No other user — even your partner — changed this note.',
    untouched: 'Another tab: this note has never been updated.',
    notSaved: 'Another tab: nothing has been saved yet.',
    separate: 'Saved — another editor is offline.',
    openTab: 'Saved successfully: another tab is open.',
    denied: 'Nothing was saved: no other user has updated the note.',
    unchanged: "Nothing was saved because someone else didn't edit this note.",
    nobody: 'Saved. No other person has changed this note.',
    elsewhere: 'No other browser tab edited this entry.',
    neverSaved: 'Someone else did not save this entry.',
    current: "Your copy isn't stale.",
    calendar: 'Saved. Your list was updated since yesterday.',
    news: 'The saved list changed since last week.',
    absent: 'No one else got there first.',
    editor: 'Share this note with another editor.',
    location: 'Saved in another folder.'
  };
  const warnings = {
    handled: 'The saved note changed',
    savedFirst: 'Someone got there first, so we kept your draft.',
    failedSave: "It didn't save because someone else edited the note.",
    failedChange: 'Nothing was saved because someone else changed this note.',
    failedTab: 'Nothing was saved: the note was updated in another tab.',
    failedCopy: 'This copy is out of date, so nothing was saved.',
    failedNewer: 'Nothing was saved — a newer version is available.',
    failedConflict: 'Not saved due to a conflict.',
    tabFirst: 'Another tab: this note was saved there first.',
    parenthesis: 'Someone else – your partner, perhaps – changed this note.',
    otherDevice: 'A different device — your phone — updated this reminder.',
    intervening: 'The note was updated since you last opened it.',
    stale: 'This copy is out of date. Review the newer version.',
    blocked: 'Not saved because a newer version is available.'
  };
  for (const mode of [
    ...Object.keys(warnings),
    'fresh',
    'other-owner',
    'read-before',
    'other-read',
    'static',
    'lost',
    'retry',
    'unrelated',
    'silent',
    'no-action',
    ...Object.keys(unrelatedStatuses)
  ]) {
    const proof = privateConflicts(origin);
    const request = (method, key = 'owner', revision = 0) => ({
      method: () => method,
      url: () => url,
      headers: () => ({ 'x-workspace': key }),
      postDataJSON: () => ({ revision, data: { note: 'draft' } })
    });
    const response = (req, status) => ({ request: () => req, url: () => url, status: () => status });
    const warning = unrelatedStatuses[mode] ?? warnings[mode] ?? warnings.handled;
    let visible = mode === 'static';
    const page = {
      locator: selector => ({
        evaluateAll: async (check, values) =>
          selector.startsWith('textarea')
            ? check([{ type: 'text', value: mode === 'lost' ? '' : 'draft', checkVisibility: () => true }], values)
            : visible
              ? [warning]
              : []
      })
    };
    proof.response(response(request('PUT'), 200), null);
    if (mode !== 'no-action') await proof.before(page);
    const read = request('GET', mode === 'other-read' ? 'other' : 'owner');
    if (mode === 'read-before') proof.request(read);
    const stale = request('PUT', mode === 'other-owner' ? 'other' : 'owner', mode === 'fresh' ? 1 : 0);
    const diagnostic = { expected: false };
    proof.request(stale);
    proof.response(response(stale, 409), diagnostic);
    if (mode !== 'read-before') proof.request(read);
    proof.response(response(read, 200), null);
    visible = mode !== 'silent';
    const messages = [
      {
        type: 'error',
        url,
        text: 'Failed to load resource: the server responded with a status of 409 (Conflict)',
        expected: false
      }
    ];
    if (mode === 'unrelated') messages.push({ type: 'error', url, text: 'Another error', expected: false });
    if (
      Object.hasOwn(unrelatedStatuses, mode) ||
      ['lost', 'static', 'silent', 'other-read', 'read-before'].includes(mode)
    )
      await assert.rejects(
        proof.after(page, async check => {
          if (!(await check())) throw Error('Missing evidence');
        }),
        /Missing evidence/
      );
    else await proof.after(page, async check => assert.equal(await check(), true));
    if (mode === 'retry') {
      proof.request(request('PUT'));
      assert.throws(() => proof.finish(messages), /retried/);
      continue;
    }
    proof.finish(messages);
    assert.equal(diagnostic.expected, Object.hasOwn(warnings, mode) || mode === 'unrelated', mode);
    assert.equal(
      messages.every(m => m.expected),
      Object.hasOwn(warnings, mode),
      mode
    );
  }
});

test('phone and desktop checks distinguish handled conflicts from unrelated errors even after reload', async t => {
  if (process.env.PEYTON_REQUIRE_CHROME !== '1' && !(await browserSetup()).available)
    return t.skip('Chrome is unavailable.');
  const task = {
    task: 'Compare an overlapping edit and save a revised reminder before reloading.',
    steps: [
      { action: 'fill', testId: 'note', value: 'My draft' },
      { action: 'click', testId: 'other', value: '' },
      { action: 'click', testId: 'save', value: '' },
      { action: 'fill', testId: 'note', value: 'Revised reminder' },
      { action: 'click', testId: 'save', value: '' },
      { action: 'reload', testId: '', value: '' },
      { action: 'text', testId: 'result', value: 'Saved revision 2 · Revised reminder' }
    ]
  };
  for (const unrelated of [false, true]) {
    const body =
      Buffer.from(`<!doctype html><meta charset="utf-8"><input data-testid="note"><button disabled data-testid="other">Other</button>
    <button data-testid="save">Save</button><p role="alert" data-testid="warning"></p><output data-testid="result"></output>
    <script>
    const headers={'Content-Type':'application/json','X-Workspace':localStorage.id??=crypto.randomUUID().replaceAll('-','').repeat(2)};
    const field=id=>document.querySelector('[data-testid="'+id+'"]');
    let revision=0;
    async function read(){const state=await(await fetch('/api/state',{headers})).json();revision=state.revision;field('result').textContent='Saved revision '+revision+' · '+(state.data?.note??'');field('other').disabled=false;}
    const write=note=>fetch('/api/state',{method:'PUT',headers,body:JSON.stringify({revision,data:{note}})});
    field('other').onclick=async()=>{await(await write('Another save')).json()};
    field('save').onclick=async()=>{
      const res=await write(field('note').value);
      if(res.status===409){
        field('warning').textContent='Someone else changed the reminder';
        if(${unrelated})console.error('Unrelated failure');
        await read();
      }else await res.json();
    };
    read();
    </script>`);
    const result = await runBrowserChecks(customerProfile(task), {
      root: '.',
      webRoot: 'web',
      output: '.',
      signal: new AbortController().signal,
      onEvent() {},
      exactOutcome: true,
      monitorOnly: true,
      requireOutcome: true,
      serve: async () => privateCheckHost(new Map([['/index.html', { body, contentType: 'text/html' }]]))
    });
    assert.equal(result.viewports.length, 2);
    for (const viewport of result.viewports) {
      assert.equal(viewport.handledConflicts, 1, JSON.stringify(viewport));
      assert.equal(viewport.consoleErrors, unrelated ? 1 : 0);
      assert.equal(viewport.unexpectedRequests, 0);
    }
    assert.equal(outcomeCheck(task, result).passed, !unrelated, result.error);
    assert.doesNotMatch(JSON.stringify(result), /My draft|Another save/);
  }
});
