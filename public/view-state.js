import { html } from './html.js';

const controls = form => [...form.querySelectorAll('input,textarea,select')];
const value = field => (field.type === 'checkbox' ? field.checked : field.value);
const values = form => new Map(controls(form).map(field => [field.id, value(field)]));

// Only hold edits in this window. A refresh can replace status and permission
// information without also replacing the user's input with stale defaults.
export function createViewState(main, modal) {
  const drafts = new Map();
  const edits = new Map();
  let route, scope;
  const settings = () => [...main.querySelectorAll('form[id][action]')];
  const baseline = new WeakMap();
  function annotate(form) {
    form.querySelector('.pending-edit')?.remove();
    const edit = edits.get(form.id);
    if (!edit) return;
    const conflicts = controls(form).filter(
      field =>
        field.type !== 'password' &&
        (!edit.base.has(field.id) || edit.base.get(field.id) !== baseline.get(form).get(field.id))
    );
    const stale = conflicts.length || edit.base.size !== baseline.get(form).size;
    form.insertAdjacentHTML(
      'beforeend',
      String(
        html`<div class="notice pending-edit" role="status">${stale ? 'Saved settings changed elsewhere. Compare the saved values and discard this draft before editing again.' : 'Unsaved changes'}${conflicts.map(field => html`<p>${field.labels?.[0]?.textContent || field.id} · saved ${String(baseline.get(form).get(field.id))}</p>`)} <button type="button" class="text-button" data-action="discard-settings">Discard changes</button></div>`
      )
    );
    if (stale) form.dataset.stale = 'true';
    if (stale) form.querySelectorAll('[type=submit]').forEach(button => (button.disabled = true));
  }
  main.addEventListener('input', ({ target }) => {
    const form = target.form;
    if (!baseline.has(form)) return;
    const base = edits.get(form.id)?.base ?? baseline.get(form);
    const fields = values(form);
    if ([...fields].every(([key, v]) => v === base.get(key)) && !form.querySelector('[type=submit]:disabled'))
      edits.delete(form.id);
    else edits.set(form.id, { base, fields });
    annotate(form);
  });
  function discard(form) {
    edits.delete(form.id);
  }
  function before(state) {
    const nextScope = state.workspace + '/' + state.projectId;
    const nextRoute = nextScope + '/' + state.view;
    const navigating = route !== nextRoute;
    if (scope !== nextScope) state.search = '';
    if (navigating) edits.clear();
    const opened = navigating
      ? []
      : [...main.querySelectorAll('details')].map(d => [d.querySelector('summary')?.textContent, d.open]);
    const titleFocused = document.activeElement?.id === 'page-title';
    const x = main.querySelector('.board')?.scrollLeft;
    scope = nextScope;
    route = nextRoute;
    return () => {
      main.querySelectorAll('details').forEach((d, i) => {
        if (opened[i] && d.querySelector('summary')?.textContent === opened[i][0]) d.open = opened[i][1];
      });
      for (const form of settings()) {
        baseline.set(form, values(form));
        const draft = edits.get(form.id);
        if (!draft) continue;
        for (const field of controls(form)) {
          if (!draft.fields.has(field.id)) continue;
          field[field.type === 'checkbox' ? 'checked' : 'value'] = draft.fields.get(field.id);
        }
        annotate(form);
      }
      if (!navigating) {
        if (titleFocused) main.querySelector('h1')?.focus({ preventScroll: true });
        if (x && main.querySelector('.board')) main.querySelector('.board').scrollLeft = x;
        return;
      }
      const focus = () => {
        if (route !== nextRoute || modal.open) return;
        window.scrollTo(0, 0);
        main.querySelector('h1')?.focus({ preventScroll: true });
      };
      if (modal.open) modal.addEventListener('close', focus, { once: true });
      else focus();
    };
  }
  function bindTicket(ticket) {
    for (const field of modal.querySelectorAll(
      'textarea[id^="answer-"],textarea[id^="correct-"],#review-feedback,textarea[id^="clarification-answer-"]'
    )) {
      const key = JSON.stringify([
        ticket.workspace,
        ticket.projectId,
        ticket.id,
        ticket.revision,
        field.id,
        field.id.startsWith('clarification-') ? ticket.decisionReviews?.at(-1)?.id : null
      ]);
      const draft = drafts.get(key);
      if (draft && draft.original === field.defaultValue) field.value = draft.value;
      field.addEventListener('input', () => {
        if (field.value === field.defaultValue) drafts.delete(key);
        else drafts.set(key, { original: field.defaultValue, value: field.value });
      });
      field.form?.addEventListener('saved', () => drafts.delete(key));
    }
  }
  return { before, discard, bindTicket };
}

export function compactNavigation(sidebar) {
  const select = sidebar.querySelector('#jump-view');
  const groups = [
    ['Workspace', '#views'],
    ['Projects', '#projects'],
    ['Settings & tools', '#tools']
  ];
  const items = groups.flatMap(([, selector]) => [...sidebar.querySelectorAll(selector + ' button')]);
  select.innerHTML = String(
    html`${groups.map(
      ([title, selector]) =>
        html`<optgroup label="${title}">${[...sidebar.querySelectorAll(selector + ' button')].map(
          button =>
            html`<option value="${items.indexOf(button)}" ${button.hasAttribute('aria-current') && 'selected'}>${[
              ...button.childNodes
            ]
              .filter(n => !n.classList?.contains('nav-symbol') && !n.classList?.contains('nav-count'))
              .map(n => n.textContent)
              .join('')
              .trim()}</option>`
        )}</optgroup>`
    )}`
  );
  select.onchange = () => items[select.value]?.click();
}

export function deliveryReturn(modal, state, home) {
  let parent;
  function prepare(kind) {
    if (!modal.open || kind === 'delivery') parent = null;
    else if (state.dialog?.kind === 'delivery' && ['ticket', 'deliverable-review'].includes(kind)) {
      parent = {
        key: state.dialog.key,
        scroll: modal.scrollTop,
        groups: [...modal.querySelectorAll('details')].map(d => d.open),
        focus: document.activeElement?.dataset.id
      };
    }
    return parent
      ? html`<button type="button" class="text-button" data-action="back-delivery">← Back to delivery review</button>`
      : '';
  }
  async function back() {
    const saved = parent;
    if (!saved) return;
    await home.handle('delivery', saved.key);
    modal.querySelectorAll('details').forEach((d, i) => (d.open = saved.groups[i] ?? d.open));
    [...modal.querySelectorAll('button[data-id]')]
      .find(b => b.dataset.id === saved.focus)
      ?.focus({ preventScroll: true });
    modal.scrollTop = saved.scroll;
  }
  modal.addEventListener('cancel', e => {
    if (parent) {
      e.preventDefault();
      modal.querySelector('[data-action=back-delivery]').click();
    }
  });
  return { prepare, back };
}
