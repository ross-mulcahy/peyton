/* global document, HTMLFormElement, addEventListener, MutationObserver */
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
    validation = false,
    retry = false,
    feedback = false,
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
    const issue = validation ? (retry ? 'both' : 'invalid') : retry ? 'retry' : feedback ? 'feedback' : 'clear';
    send(['editor', stage, issue, outcome].join(':'));
    stage = 'direct';
  }
  const save = '[data-testid="save"], [data-testid="submit"], [data-testid^="save-"], form [type="submit"]';
  // Some editors stay mounted. Do not treat a hidden submit control
  // as an open editor or let its old validation state affect a new draft.
  const exposed = selectors =>
    [...document.querySelectorAll(selectors)].some(node => !node.closest('[hidden], [aria-hidden="true"]'));
  // One lookup spans any number of search/filter adjustments. Only
  // count an empty state that appears after input and lasts past typing.
  // Never transmit a query, selector, text, URL or the sequence of actions.
  const empty = '[data-testid="empty"],[data-testid="inventory-empty"],[data-testid="no-results"],.empty';
  let stage = 'direct',
    pending,
    wasEmpty = false;
  function lookup(feature) {
    adopt(feature);
    if (stage === 'direct') {
      wasEmpty = exposed(empty);
      stage = 'found';
    }
    clearTimeout(pending);
    pending = setTimeout(() => {
      if (exposed(empty)) {
        if (!wasEmpty) stage = 'empty';
      } else {
        wasEmpty = false;
        if (stage === 'empty') stage = 'recovered';
      }
    }, 450);
  }
  function stopLookup() {
    clearTimeout(pending);
    if (stage === 'empty' && !exposed(empty)) stage = 'recovered';
  }
  function leave() {
    opening.disconnect();
    clearTimeout(deadline);
    if (active) finish('left');
    else if (stage !== 'direct') {
      stopLookup();
      send('lookup:' + stage);
      stage = 'direct';
    }
  }
  // Count an editor exit after submit, not the submit click. If the editor
  // stays open the same attempt spans all validation errors and retries.
  const observer = new MutationObserver(() => {
    if (!active) return;
    if (!exposed(save)) {
      finish(cancelling ? 'cancelled' : submitted ? 'succeeded' : 'left');
    } else if (submitted) {
      if (exposed('[aria-invalid="true"], [data-testid^="error-"]:not(:empty)')) validation = true;
      else if (exposed('[data-testid="form-feedback"]:not(:empty)')) feedback = true;
    }
  });
  // Observe the actual transition instead of guessing when a renderer
  // will finish. This also covers a fast keyboard save before the next timer.
  const observe = observer =>
    observer.observe(document, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['aria-invalid', 'hidden', 'aria-hidden']
    });
  let action, deadline;
  const opening = new MutationObserver(() => {
    if (active || !exposed(save)) return;
    opening.disconnect();
    clearTimeout(deadline);
    stopLookup();
    adopt(action);
    active = true;
    validation = retry = feedback = submitted = attempted = cancelling = false;
    observe(observer);
  });
  function submit() {
    if (attempted) retry = true;
    submitted = attempted = true;
    cancelling = false;
  }
  // A native submit can also follow a trusted click. Hold the submitter
  // just through that activation so one press cannot masquerade as a retry.
  let button;
  addEventListener(
    'submit',
    event => {
      if (
        !active ||
        !event.isTrusted ||
        !(event.target instanceof HTMLFormElement) ||
        !event.target.querySelector(save)
      )
        return;
      if (!button || event.submitter !== button) submit();
      button = null;
    },
    true
  );
  const control = event => event.target?.closest?.('[data-testid],button,input,select');
  const id = node => node?.getAttribute('data-testid') ?? '';
  addEventListener(
    'click',
    event => {
      if (!event.isTrusted) return;
      const node = control(event),
        key = id(node);
      if (/^(add|append|new|create|edit)(-|$)/.test(key)) {
        if (!active && !exposed(save)) {
          action = /^edit(-|$)/.test(key) ? 'edit' : 'create';
          observe(opening);
          clearTimeout(deadline);
          deadline = setTimeout(() => opening.disconnect(), 1500);
        }
      } else if (/^(inspect|reconcile|compare)(-|$)/.test(key)) adopt('inspect');
      else if (/^(refresh|reload)(-|$)/.test(key)) adopt('refresh');
      else if (!active && /^filter(-|$)/.test(key)) lookup('filter');
      if (!active && /^(refresh|reload|nav)(-|$)/.test(key)) leave();
      if (!active) return;
      cancelling = /^(cancel|discard)(-|$)/.test(key);
      if (node?.matches(save)) {
        button = node;
        setTimeout(() => {
          button = null;
        }, 0);
        submit();
      } else submitted = false;
    },
    true
  );
  addEventListener(
    'invalid',
    event => {
      if (active && event.isTrusted) {
        validation = true;
        submitted = false;
      }
    },
    true
  );
  addEventListener(
    'input',
    event => {
      if (!event.isTrusted || active) return;
      const node = control(event);
      if (node?.matches('input[type="search"]') || /^search(-|$)/.test(id(node))) lookup('search');
      else if (
        /^(filter|inventory-attention|attention|due-soon|status|kind)(-|$)/.test(id(node)) ||
        (id(node) === 'only' && node.matches('input[type="checkbox"]'))
      )
        lookup('filter');
    },
    true
  );
  addEventListener('pagehide', leave);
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
