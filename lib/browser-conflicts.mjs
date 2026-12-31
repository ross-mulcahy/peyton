// A changed status is not necessarily a warning. Look for an out-of-date
// copy, an intervening edit or a second editor in the same clause.
function warnsOfConflict(text) {
  // A label or an aside may separate the editor from a completed action.
  // Don't combine a generic success with an editor mentioned only afterwards.
  function interveningEdit(clause) {
    let earlierEditor = false;
    for (const part of clause.split(/[:–—]| - /)) {
      if (earlierEditor && /\b(?:changed|edited|updated|saved|modified)\b/i.test(part)) return true;
      const editor =
        /\b(?:(?:someone|somebody) else|(?:other|another|different|second) (?:browser )?(?:window|tab|editor|session|person|user|device)|elsewhere)\b/i.exec(
          part
        );
      if (!editor || /\bno $/i.test(part.slice(0, editor.index))) continue;
      if (/\b(?:change[ds]?|edit(?:s|ed)?|update[ds]?|save[ds]?|modified|modifies)\b/i.test(part)) return true;
      earlierEditor = true;
    }
    return false;
  }
  return (
    text
      .replace(/\s+/g, ' ')
      .replaceAll('’', "'")
      .replace(/\b(?:did not|didn't|never) (?:save|edit|update|change|modify)\b/gi, '')
      // A failed save does not itself prove or disprove an earlier edit.
      .replace(/\b(?:nothing (?:(?:is|was|has been|had been) )?|(?:not|never|\w+n't) (?:yet )?(?:been )?)saved\b/gi, '')
      .split(/[.!?;]|\b(?:because|so)\b/i)
      .some(clause => {
        if (
          /\b(?:nothing|nobody|no one(?: else)?|no (?:other|different|second) (?:browser )?\w+) (?:(?:has|is|was|had|been|recently) ){0,3}(?:changed|edited|updated|modified|saved|stale|outdated|out of date)\b/i.test(
            clause
          ) ||
          /\b(?:no|not|without|never|\w+n't) (?:(?:any|a|an|now|longer|yet|been) ){0,2}(?:conflicts?|outdated|out of date|stale|newer|changed|updated|edited|modified|another edit)\b/i.test(
            clause
          )
        )
          return false;
        // An update since a calendar date is ordinary activity. Relate the
        // change to this editor's copy or another person's earlier save.
        const sinceRead =
          /\b(?:changed|edited|updated|modified|moved on) since (?:you (?:last )?(?:opened|read|loaded|viewed|edited|saved|started)|(?:your |the )?(?:last )?(?:edit|read|save|load|refresh|visit))\b/i.test(
            clause
          );
        return (
          /\b(?:conflict|outdated|out of date|stale|another edit)\b/i.test(clause) ||
          /\bnewer (?:\w+ ){0,2}(?:version|revision|copy|edit|changes?|save|data|record|note)\b/i.test(clause) ||
          sinceRead ||
          /\b(?:someone|somebody) (?:else )?(?:got there|saved) first\b/i.test(clause) ||
          /\b(?:saved|shared) \w+ (?:has )?changed\b(?! since\b)/i.test(clause) ||
          interveningEdit(clause)
        );
      })
  );
}

// Only the trusted, disposable private check host uses this protocol. A 409
// stays an error until the browser demonstrates how it protected the draft.
export function privateConflicts(origin, sharedWorkspace = undefined) {
  const state = origin + '/api/state';
  const path = url => (url.startsWith(origin + '/') ? url.slice(origin.length) : '');
  const isWriteTarget = url =>
    url === state || /^\/api\/records\/[a-z][a-z0-9_-]{0,31}\/[a-z0-9][a-z0-9_-]{0,63}$/.test(path(url));
  const collection = url => /^\/api\/records\/[a-z][a-z0-9_-]{0,31}(?:\?|$)/.test(path(url));
  const pages = new WeakMap();
  const drafts = new WeakMap();
  const pendingWrites = new Set();
  // The trusted host supplies an ephemeral shared identity only for
  // deliberate overlaps. Never accept two writes by one page as two editors.
  const readers = new Map(),
    commits = new Map(),
    handled = new Map();
  const observe = (url, editor) => {
    if (!editor) return;
    if (!readers.has(url)) readers.set(url, new Set());
    readers.get(url).add(editor);
  };
  let witnessedOverlap = false;
  let action,
    pending,
    locked = false,
    retried = false;
  const warnings = page =>
    page.locator('[role="alert"], [role="status"], [aria-live]').evaluateAll(nodes =>
      nodes
        .filter(
          node =>
            node.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && node.getClientRects().length
        )
        .map(node => node.innerText?.trim())
        .filter(Boolean)
    );
  return {
    isWriteTarget,
    fill(page, field, value, kind = 'fill') {
      if (!sharedWorkspace) return;
      if (!drafts.has(page)) drafts.set(page, new Map());
      drafts.get(page).set(field, { field, kind, value: value.trim() });
    },
    // The host supplies just the IDs seen on this particular page. A
    // different record or a refresh of an unrelated page is no proof.
    readPage(request, body) {
      if (!collection(request.url()) || !Array.isArray(body.items)) return;
      const base = request.url().split('?')[0];
      pages.set(
        request,
        body.items.filter(row => !row.archived).map(row => base + '/' + row.id)
      );
    },
    async before(page) {
      action = { page, previous: new Map(commits), warnings: commits.size ? await warnings(page) : [] };
      locked = false;
    },
    request(request) {
      if (!isWriteTarget(request.url()) && !collection(request.url())) return;
      if (sharedWorkspace && action && request.frame().page() === action.page) {
        if (request.method() === 'GET' && !action.saved && !action.preflight) action.preflight = request;
        if (request.method() === 'PUT') action.saved = true;
      }
      if (request.method() === 'PUT') {
        pendingWrites.add(request);
        if (locked) retried = true;
      }
      if (pending && request.method() === 'GET') pending.refresh.add(request);
    },
    finished(request) {
      if (action?.preflight === request) action.ready = true;
    },
    failed(request) {
      pendingWrites.delete(request);
    },
    response(response, diagnostic) {
      const url = response.url();
      if (!isWriteTarget(url) && !collection(url)) return;
      const request = response.request(),
        key = sharedWorkspace ?? request.headers()['x-workspace'],
        editor = sharedWorkspace ? request.frame().page() : null;
      pendingWrites.delete(request);
      if (!key) return;
      if (request.method() === 'GET') {
        if (response.status() === 200) {
          const targets = collection(url) ? (pages.get(request) ?? []) : [url];
          if (collection(url) && pages.has(request) && !new URL(url).searchParams.has('after'))
            observe(url.split('?')[0], editor);
          for (const target of targets) {
            observe(target, editor);
            if (
              pending?.url === target &&
              pending.refresh.has(request) &&
              key === pending.key &&
              editor === pending.editor
            )
              pending.read = true;
          }
        }
        return;
      }
      if (!isWriteTarget(url) || request.method() !== 'PUT' || ![200, 409].includes(response.status())) return;
      const { revision, data } = request.postDataJSON();
      if (response.status() === 200) {
        const bothRead =
          readers.get(url)?.size === 2 ||
          (revision === 0 && url !== state && readers.get(url.slice(0, url.lastIndexOf('/')))?.size === 2);
        commits.set(url, { key, revision: revision + 1, editor, bothRead });
        return;
      }
      const last = commits.get(url);
      if (!last || action?.previous.get(url) !== last || key !== last.key || revision >= last.revision || locked)
        return;
      if (editor && (!last.bothRead || last.editor === editor || action.page !== editor)) return;
      locked = true;
      const submitted = [];
      const collect = value => {
        if (typeof value === 'string' && value.trim()) submitted.push(value.trim());
        else if (typeof value === 'number' || typeof value === 'boolean') submitted.push(String(value));
        else if (value && typeof value === 'object') Object.values(value).forEach(collect);
      };
      collect(data);
      const edits = editor ? [...(drafts.get(editor)?.values() ?? [])] : [];
      pending = {
        url,
        key,
        editor,
        diagnostic,
        refresh: new WeakSet(),
        read: false,
        edits,
        submitted
      };
      return true;
    },
    async after(page, wait) {
      // Some editors read the current revision before writing. Let the
      // initiating page process that read before switching editors, but
      // never wait for background polling or a response after the save.
      if (action?.preflight && !action.saved) {
        await wait(() => action.ready || action.saved);
        await page.evaluate(() => true);
      }
      // Wait for the state or record PUT status,
      // never for an unrelated response body the app may not consume.
      if (pendingWrites.size) await wait(() => pendingWrites.size === 0);
      if (pending) {
        const conflict = pending;
        // Never put submitted text, workspace identity or page contents in the report.
        const retained = () =>
          page.locator('textarea:visible:enabled, input:visible:enabled, select:visible:enabled').evaluateAll(
            (fields, { submitted, edits, editor }) => {
              const editable = fields.filter(
                field => field.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && !field.readOnly
              );
              if (!editor)
                return editable.some(
                  field => ['text', 'textarea', 'search'].includes(field.type) && submitted.includes(field.value.trim())
                );
              // A matching value in a different control is not the draft.
              return (
                edits.some(edit => submitted.includes(edit.value)) &&
                edits.every(edit => {
                  const matches = editable.filter(field => field.getAttribute('data-testid') === edit.field);
                  if (matches.length !== 1) return false;
                  const field = matches[0];
                  if (edit.kind === 'check' || edit.kind === 'uncheck') return String(field.checked) === edit.value;
                  return (
                    (edit.kind === 'select') === field.type.startsWith('select-') && field.value.trim() === edit.value
                  );
                })
              );
            },
            { submitted: conflict.submitted, edits: conflict.edits, editor: !!conflict.editor }
          );
        let issue = 'refresh';
        try {
          await wait(async () => {
            if (!conflict.read) return false;
            issue = 'warning';
            const warned = (await warnings(page)).some(
              text => !action.warnings.includes(text) && warnsOfConflict(text)
            );
            if (!warned) return false;
            issue = 'draft';
            return retained();
          });
          // A refresh may schedule a delayed reset. Watch the original
          // controls for four seconds, stopping at the first lost draft.
          if (conflict.editor) {
            const end = Date.now() + 4000;
            do {
              await page.waitForTimeout(250);
              if (!(await retained()))
                throw Object.assign(Error('Browser assertion did not become true after the refresh'), {
                  assertionTimeout: true
                });
            } while (Date.now() < end);
          }
        } catch (error) {
          error.conflictIssue = issue;
          throw error;
        }
        conflict.diagnostic.expected = true;
        conflict.diagnostic.kind = 'handled_conflict';
        if (conflict.editor) witnessedOverlap = true;
        handled.set(conflict.url, (handled.get(conflict.url) ?? 0) + 1);
        pending = null;
      }
      action = null;
    },
    get missingOverlap() {
      return !!sharedWorkspace && !witnessedOverlap;
    },
    finish(messages) {
      if (retried) throw Error('A stale save was retried without another interaction.');
      // Chromium emits a matching resource error. Never whitelist the path or
      // suppress arbitrary console.error calls, even on a successful replay.
      for (const message of messages)
        if (
          handled.get(message.url) > 0 &&
          message.type === 'error' &&
          /^Failed to load resource: the server responded with a status of 409 (?:\(Conflict\)|\(\))$/.test(
            message.text
          )
        ) {
          message.expected = true;
          handled.set(message.url, handled.get(message.url) - 1);
        }
    }
  };
}
