import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import { hidesAfterTick } from './upgrade-display.mjs';

const elements = 'body *';
const controls =
  'button,a[href],[role="button"],input,select,textarea,[contenteditable="true"],[role="checkbox"],[role="switch"]';
const rows = 'li,tr,article,[role="row"],[role="listitem"],[data-record-id]';

// Some old apps use plain inputs to display saved choices. Distinguish those
// from interactive controls, including apps using delegated event handlers.
export function watchInputs(name) {
  const events = new WeakMap();
  const listen = EventTarget.prototype.addEventListener;
  EventTarget.prototype.addEventListener = function (type, ...args) {
    if (['change', 'input', 'click', 'submit', 'keydown', 'keyup', 'keypress', 'blur'].includes(type)) {
      if (!events.has(this)) events.set(this, new Set());
      events.get(this).add(type);
    }
    return listen.call(this, type, ...args);
  };
  Object.defineProperty(globalThis, name, {
    value(element, types, direct = false) {
      for (let node = element; node; node = direct ? null : node.parentNode || node.defaultView)
        if (types.some(type => node['on' + type] || events.get(node)?.has(type))) return true;
      return false;
    }
  });
}

async function inventory(page, name) {
  return page.evaluate(
    ({ name, rows, controls, elements }) => {
      const nodes = Array.from(globalThis.document.querySelectorAll(elements));
      const shown = node =>
        node.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && node.getClientRects().length;
      const items = Array.from(globalThis.document.querySelectorAll(rows)).filter(shown);
      return nodes.flatMap((node, index) => {
        const clickable = globalThis[name](node, ['click'], true);
        if ((!node.matches(controls) && !clickable) || !shown(node) || node.readOnly) return [];
        const row = node.closest(rows);
        const button =
          !node.matches('input,select,textarea,[contenteditable="true"]') ||
          node.matches('input:is([type="submit"],[type="button"],[type="reset"],[type="image"])');
        const kind = button ? 'button' : node.type;
        const peers = row && Array.from(row.querySelectorAll(controls)).filter(n => n.type === kind && shown(n));
        return [
          {
            index,
            kind,
            row: row ? items.indexOf(row) : -1,
            id: row?.getAttribute('data-record-id') ?? null,
            position: peers ? peers.indexOf(node) : -1,
            testId: node.dataset.testid,
            role: node.getAttribute('role') || node.localName,
            elementId: node.id,
            label: (node.getAttribute('aria-label') || (button && (node.innerText || node.value)) || '').trim(),
            active: globalThis[name](node, ['change', 'input', 'blur', 'click']),
            form: node.form ? Array.from(globalThis.document.forms).indexOf(node.form) : null,
            enter: kind === 'text' && (!!node.form || globalThis[name](node, ['keydown', 'keyup', 'keypress'])),
            disabled: node.matches(':disabled'),
            value: kind === 'checkbox' ? node.checked : node.value,
            alternatives:
              kind === 'select-one'
                ? Array.from(node.options)
                    .filter(o => !o.disabled && !o.selected)
                    .map(o => o.value)
                : null
          }
        ];
      });
    },
    { name, rows, controls, elements }
  );
}

// A view can insert text rows before a form, changing DOM indices. Compare
// controls in order, preserving duplicates and their form/row associations.
// Ignore the text we filled to exercise a conditional view handler.
export async function controlLayout(page, name) {
  return (await inventory(page, name)).map(({ index, value, ...control }) => control);
}

const save = /^(?:add|save|create|store|update|submit|remember)\b/i;
const remove = /^(?:remove|delete|archive)\b/i;
const view = /^(?:show|view|open|see|filter|sort|next|previous|back)\b/i;
const text = c => ['textarea', 'text'].includes(c.kind);

// Only use a complete mapping. Partial examples and ambiguous controls do
// not provide evidence that the actual write path is safe.
function plans(button, fields, tasks) {
  const matches = [];
  for (const { steps } of tasks) {
    const click = steps.findIndex(s => s.action === 'click');
    if (click < 1 || !button.testId || steps[click].testId !== button.testId) continue;
    const inputs = steps.slice(0, click);
    if (!inputs.every(s => ['fill', 'select', 'check', 'uncheck'].includes(s.action))) continue;
    const mapped = inputs.map(s => fields.filter(c => c.testId === s.testId));
    if (mapped.some(m => m.length !== 1)) continue;
    if (fields.some(f => !f.disabled && !mapped.some(([field]) => f === field))) continue;
    if (inputs.some(s => ['fill', 'select'].includes(s.action) && !s.value.trim())) continue;
    const chosen = inputs.findIndex((s, i) => s.action === 'fill' && s.value.trim() && text(mapped[i][0]));
    if (chosen < 0) continue;
    matches.push(inputs.map((step, i) => ({ ...step, index: mapped[i][0].index, primary: chosen === i })));
  }
  if (!matches.length && fields.length === 1 && text(fields[0]) && save.test(button.label))
    matches.push([{ index: fields[0].index, action: 'fill', primary: true, value: '' }]);
  return matches;
}

export async function saveActions(page, name, tasks, initial) {
  const all = await inventory(page, name);
  const fields = all.filter(c => c.kind !== 'button');
  const items = initial.rows.filter(r => r.item);
  const actions = [];
  const covered = new Set();
  for (const button of all.filter(c => c.kind === 'button')) {
    if (remove.test(button.label) || remove.test(button.testId)) {
      if (button.disabled || !items[button.row]) return false;
      actions.push({ ...button, kind: 'remove' });
    } else if (save.test(button.label) || save.test(button.testId)) {
      const form = fields.filter(f => f.row === button.row && f.form === button.form);
      const choices = plans(button, form, tasks);
      if (!choices.length) return false;
      for (const inputs of choices) {
        const primary = inputs.find(s => s.primary);
        const field = form.find(c => c.index === primary.index);
        for (const input of inputs) covered.add(input.index);
        const click = {
          ...button,
          inputs,
          kind: field.value ? 'edit' : 'add',
          before: field.value,
          supplied: primary.value
        };
        actions.push(click);
        for (const step of inputs) {
          if (form.find(c => c.index === step.index).enter) actions.push({ ...click, enterAt: step.index });
        }
      }
    } else if (view.test(button.label) && !button.disabled) {
      actions.push({ ...button, kind: 'view' });
    } else return false;
  }
  // A view-labelled button beside a save must also remain read-only
  // with the form populated, when its handler may take another branch.
  const saves = actions.filter(action => action.inputs && action.enterAt === undefined);
  for (const button of actions.filter(action => action.kind === 'view')) {
    for (const save of saves) {
      if (button.row === save.row && button.form === save.form)
        actions.push({ ...button, inputs: save.inputs, supplied: save.supplied });
    }
  }
  for (const field of fields) {
    if (field.disabled || covered.has(field.index)) continue;
    if (field.enter) {
      if (fields.filter(f => f.row === field.row && f.form === field.form).length !== 1) return false;
      actions.push({ ...field, kind: field.value ? 'edit' : 'add', before: field.value, submit: true });
      continue;
    }
    if (!field.active) {
      if (field.form !== null || (text(field) && !field.value)) return false;
      continue;
    }
    if (field.kind === 'checkbox' && items[field.row])
      actions.push({ ...field, kind: 'tick', before: field.value, after: !field.value });
    else if (field.kind === 'select-one' && items[field.row] && field.alternatives.length) {
      for (const after of field.alternatives) actions.push({ ...field, kind: 'select', before: field.value, after });
    } else if (text(field) && field.value) actions.push({ ...field, kind: 'edit', before: field.value });
    else return false;
  }
  return actions;
}

export async function trySave(page, action, initial, start) {
  const { kind, before, row, id, inputs, supplied } = action;
  const after =
    inputs || ['add', 'edit'].includes(kind)
      ? supplied && supplied !== before
        ? supplied
        : 'Trial ' + randomBytes(4).toString('hex')
      : action.after;
  const item = initial.rows.filter(r => r.item)[row];
  if (row >= 0 && !item) return false;
  start({ kind, before, after, item, id });
  const locate = index => page.locator(elements).nth(index);
  const target = locate(action.index);
  if (inputs) {
    for (const step of inputs) {
      const field = locate(step.index);
      if (step.action === 'fill') await field.fill(step.primary ? after : step.value);
      else if (step.action === 'select') await field.selectOption(step.value);
      else await field.setChecked(step.action === 'check');
    }
    if (action.enterAt !== undefined) await locate(action.enterAt).press('Enter');
    else await target.click();
  } else if (kind === 'edit' || kind === 'add') {
    await target.fill(after);
    if (action.submit) await target.press('Enter');
    else await target.blur();
  } else if (kind === 'select') await target.selectOption(after);
  else await target.click();
  return true;
}

// The API proves exactly what changed in storage. Also check the reopened
// screen, preserving each untouched row and the order of duplicate labels.
export function reopenedSave(initial, reopened, action, edit, brief) {
  // A once-ambiguous title may become unique after deleting its duplicate.
  // Compare rendered fields, not display-review metadata derived from them.
  const visible = view =>
    view.rows
      .filter(r => r.item)
      .map(({ words, controls, checks, selections }) => ({ words, controls, checks, selections }));
  const before = visible(initial);
  const after = visible(reopened);
  if (['add', 'edit'].includes(edit.kind) && !reopened.sawSave) return false;
  if (edit.kind === 'add') {
    let i = 0;
    for (const row of after) if (equal(row, before[i])) i++;
    return i === before.length;
  }
  const i = action.row;
  if (i < 0) return equal(before, after);
  const rest = before.toSpliced(i, 1);
  if (
    edit.kind === 'remove' ||
    (edit.kind === 'tick' && hidesAfterTick(brief, edit.after) && after.length === rest.length)
  )
    return equal(rest, after);
  if (!after[i] || !equal(rest, after.toSpliced(i, 1))) return false;
  if (edit.kind === 'tick')
    return (
      equal(before[i].words, after[i].words) &&
      equal(before[i].selections, after[i].selections) &&
      equal(before[i].checks.with(action.position, edit.after), after[i].checks)
    );
  if (edit.kind === 'select')
    return (
      equal(before[i].checks, after[i].checks) &&
      equal(before[i].selections.with(action.position, [edit.after]), after[i].selections)
    );
  return before[i].controls === after[i].controls && after[i].words.includes(edit.after);
}
