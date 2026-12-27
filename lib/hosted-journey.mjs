/* global document, addEventListener, MutationObserver */
// Sent as a standalone host script. Only recognised actions on trusted
// browser events are observed. Don't read fields, labels or page content.
// Keep state in memory until document exit. Never alter application events,
// fetch, storage, navigation or the result of a save.
function watchJourney() {
  const scope = document.currentScript?.getAttribute('data-scope');
  if (!scope) return;
  const seen = new Set();
  let active = false,
    attempted = false,
    friction = false,
    submitted = false,
    cancelling = false;
  let remaining = 128;
  const send = event => {
    if (remaining-- <= 0) return;
    void fetch('/api/journey', {
      method: 'POST',
      mode: 'same-origin',
      credentials: 'same-origin',
      redirect: 'error',
      keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([scope, event])
    }).catch(() => {});
  };
  function adopt(feature) {
    if (seen.has(feature)) return;
    send((seen.size ? 'more:' : 'first:') + feature);
    seen.add(feature);
  }
  function finish(outcome) {
    if (!active) return;
    observer.disconnect();
    active = false;
    send((friction ? 'retry:' : 'exit:') + outcome);
  }
  const save = '[data-testid="save"], [data-testid="submit"], [data-testid^="save-"], form [type="submit"]';
  // Some editors stay mounted. Do not treat a hidden submit control
  // as an open editor or let its old validation state affect a new draft.
  const exposed = selectors =>
    [...document.querySelectorAll(selectors)].some(node => !node.closest('[hidden], [aria-hidden="true"]'));
  // Count an editor exit after submit, not the submit click. If the editor
  // stays open the same attempt spans all validation errors and retries.
  const observer = new MutationObserver(() => {
    if (!active) return;
    if (!exposed(save)) {
      finish(cancelling ? 'cancelled' : submitted ? 'succeeded' : 'left');
    } else if (
      submitted &&
      exposed('[aria-invalid="true"], [data-testid^="error-"]:not(:empty), [data-testid="form-feedback"]:not(:empty)')
    ) {
      friction = true;
    }
  });
  const control = event => event.target?.closest?.('[data-testid],button,input,select');
  const id = node => node?.getAttribute('data-testid') ?? '';
  addEventListener(
    'click',
    event => {
      if (!event.isTrusted) return;
      const node = control(event),
        key = id(node);
      if (/^(add|append|new|create|edit)(-|$)/.test(key)) {
        const wasOpen = exposed(save);
        setTimeout(() => {
          if (wasOpen || active || !exposed(save)) return;
          adopt(/^edit(-|$)/.test(key) ? 'edit' : 'create');
          active = true;
          friction = submitted = attempted = cancelling = false;
          observer.observe(document, {
            subtree: true,
            childList: true,
            attributes: true,
            attributeFilter: ['aria-invalid', 'hidden', 'aria-hidden']
          });
        }, 0);
      } else if (/^(inspect|reconcile|compare)(-|$)/.test(key)) adopt('inspect');
      else if (/^(refresh|reload)(-|$)/.test(key)) adopt('refresh');
      else if (/^filter(-|$)/.test(key)) adopt('filter');
      if (!active) return;
      cancelling = /^(cancel|discard)(-|$)/.test(key);
      if (node?.matches(save)) {
        if (attempted) friction = true;
        submitted = attempted = true;
      } else submitted = false;
    },
    true
  );
  addEventListener(
    'invalid',
    event => {
      if (active && event.isTrusted) friction = true;
    },
    true
  );
  addEventListener(
    'input',
    event => {
      if (!event.isTrusted || active) return;
      const node = control(event);
      if (node?.matches('input[type="search"]') || /^search(-|$)/.test(id(node))) adopt('search');
      else if (
        /^(filter|inventory-attention|attention|due-soon|status|kind)(-|$)/.test(id(node)) ||
        (id(node) === 'only' && node.matches('input[type="checkbox"]'))
      )
        adopt('filter');
    },
    true
  );
  addEventListener('pagehide', () => finish('left'));
}

export const journeyScript = '(' + watchJourney.toString() + ')();';

// The immutable release remains unchanged on disk and in anonymous health
// checks. Only authenticated document loads receive the host script.
export function journeyDocument(bytes, scope) {
  if (!scope || !/^[a-f0-9]{64}$/.test(scope)) return bytes;
  const html = bytes.toString('utf8');
  if (html.includes('\uFFFD')) return bytes;
  return html.replace(
    /<\/body>\s*<\/html>\s*$/i,
    '<script defer src="/api/journey.js" data-scope="' + scope + '"></script>$&'
  );
}
