// Only the trusted, disposable private check host uses this protocol. A 409
// stays an error until the browser demonstrates how it protected the draft.
export function privateConflicts(origin) {
  const url = origin + '/api/state';
  const pendingWrites = new Set();
  let last,
    action,
    pending,
    locked = false,
    retried = false,
    handled = 0;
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
    async before(page) {
      action = { previous: last, warnings: last ? await warnings(page) : [] };
      locked = false;
    },
    request(request) {
      if (request.url() !== url) return;
      if (request.method() === 'PUT') {
        pendingWrites.add(request);
        if (locked) retried = true;
      }
      if (pending && request.method() === 'GET') pending.refresh.add(request);
    },
    failed(request) {
      pendingWrites.delete(request);
    },
    response(response, diagnostic) {
      if (response.url() !== url) return;
      const request = response.request(),
        key = request.headers()['x-workspace'];
      pendingWrites.delete(request);
      if (!key) return;
      if (request.method() === 'GET') {
        if (pending?.refresh.has(request) && key === pending.key && response.status() === 200) pending.read = true;
        return;
      }
      if (request.method() !== 'PUT' || ![200, 409].includes(response.status())) return;
      const { revision, data } = request.postDataJSON();
      if (response.status() === 200) {
        last = { key, revision: revision + 1 };
        return;
      }
      if (!action?.previous || action.previous !== last || key !== last.key || revision >= last.revision || locked)
        return;
      locked = true;
      pending = {
        key,
        diagnostic,
        refresh: new WeakSet(),
        read: false,
        values: Object.values(data).filter(value => typeof value === 'string' && value.trim())
      };
      return true;
    },
    async after(page, wait) {
      // Only a state PUT can produce a draft conflict. Wait for its status,
      // never for an unrelated response body the app may not consume.
      if (pendingWrites.size) await wait(() => pendingWrites.size === 0);
      if (pending) {
        const conflict = pending;
        // Never put submitted text, workspace identity or page contents in the report.
        await wait(
          async () =>
            conflict.read &&
            (await warnings(page)).some(
              text =>
                !action.warnings.includes(text) &&
                /\b(changed|conflict|newer|outdated|another edit|someone else)\b/i.test(text)
            ) &&
            (await page
              .locator('textarea:visible:enabled, input:visible:enabled')
              .evaluateAll(
                (fields, values) =>
                  fields.some(
                    field =>
                      field.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
                      !field.readOnly &&
                      ['text', 'textarea', 'search'].includes(field.type) &&
                      values.includes(field.value.trim())
                  ),
                conflict.values
              ))
        );
        conflict.diagnostic.expected = true;
        conflict.diagnostic.kind = 'handled_conflict';
        handled++;
        pending = null;
      }
      action = null;
    },
    finish(messages) {
      if (retried) throw Error('A stale save was retried without another interaction.');
      // Chromium emits a matching resource error. Never whitelist the path or
      // suppress arbitrary console.error calls, even on a successful replay.
      let remaining = handled;
      for (const message of messages)
        if (
          remaining &&
          message.url === url &&
          message.type === 'error' &&
          /^Failed to load resource: the server responded with a status of 409 (?:\(Conflict\)|\(\))$/.test(
            message.text
          )
        ) {
          message.expected = true;
          remaining--;
        }
    }
  };
}
