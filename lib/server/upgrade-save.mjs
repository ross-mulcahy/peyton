import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import { hidesAfterTick } from './upgrade-display.mjs';

const elements = 'body *';
const maxActions = 256;
const controls =
  'button,a[href],[role="button"],input,select,textarea,[contenteditable="true"],[role="checkbox"],[role="switch"]';
const rows = 'li,tr,article,[role="row"],[role="listitem"],[data-record-id]';
// Keep row identities local to the inventory. They never become part of
// an action, an approval preview or a persisted result.
const rowKeys = new WeakMap();
const delegatedTargets = new WeakMap();
const delegatedEvents = new WeakMap();
const probeKeys = new WeakMap();

// Some old apps use plain inputs to display saved choices. Distinguish those
// from interactive controls, including apps using delegated event handlers.
export function watchInputs(name) {
  const events = new WeakMap();
  const listen = EventTarget.prototype.addEventListener;
  const pointer = ['click', 'dblclick', 'mousedown', 'mouseup', 'pointerdown', 'pointerup'];
  // Only arm this for a control with its own save trial. A label's
  // listeners must still run. Its native activation clicks the associated
  // control *after* propagation, unlike a click made by an app handler.
  let probe;
  Object.defineProperty(globalThis, name + 'probe', {
    value(element, doubleClick) {
      if (!element) {
        const complete = !probe || (!probe.doubleClick && probe.labelClick);
        probe = undefined;
        return !!complete;
      }
      const control = element.closest('label')?.control;
      probe = { element, doubleClick, forwarded: control && !control.contains(element) && control };
    }
  });
  for (const type of pointer) {
    listen.call(
      globalThis,
      type,
      event => {
        if (!probe) return;
        if (type === 'click' && event.target === probe.forwarded) {
          const original = probe.labelClick;
          if (
            original?.eventPhase !== Event.NONE ||
            original.defaultPrevented ||
            original.isTrusted !== event.isTrusted
          )
            return;
          event.preventDefault();
          event.stopImmediatePropagation();
          if (probe.doubleClick) probe.labelClick = undefined;
          else probe = undefined;
          return;
        }
        if (event.target !== probe.element) return;
        if (type === 'dblclick') {
          probe = undefined;
          return;
        }
        if (probe.forwarded) {
          if (type === 'click') probe.labelClick = event;
          return;
        }
        // Suppress only the precursor events on the button or checkbox.
        // Disarm above before dispatching the real double-click handler.
        if (type === 'click') event.preventDefault();
        if (probe.doubleClick) event.stopImmediatePropagation();
        else if (type === 'click') probe = undefined;
      },
      true
    );
  }
  EventTarget.prototype.addEventListener = function (type, ...args) {
    if (['change', 'input', ...pointer, 'submit', 'keydown', 'keyup', 'keypress', 'blur'].includes(type)) {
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

export async function inventory(page, name) {
  probeKeys.set(page, name + 'probe');
  const result = await page.evaluate(
    ({ name, rows, controls, elements, maxActions }) => {
      const { document } = globalThis;
      const pointer = ['click', 'mousedown', 'mouseup', 'pointerdown', 'pointerup'];
      const hosts = [globalThis, document, document.documentElement, document.body];
      const delegated = [...pointer, 'dblclick'].filter(type =>
        hosts.some(host => globalThis[name](host, [type], true))
      );
      const nodes = Array.from(document.querySelectorAll(elements));
      const positions = new Map(nodes.map((node, index) => [node, index]));
      const shown = node =>
        node.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && node.getClientRects().length;
      const items = Array.from(globalThis.document.querySelectorAll(rows)).filter(shown);
      // Include the page background and wrappers, whose handlers can
      // distinguish a direct hit from an event bubbling up from a child.
      const targets = [];
      const pageClick = delegated.some(type => type !== 'dblclick');
      const pageDouble = delegated.includes('dblclick');
      for (const index of [-2, -1]) {
        if (pageClick) targets.push({ index });
        if (pageDouble) targets.push({ index, doubleClick: true });
      }
      const clickTargets = new Set(pageClick ? [document.body] : []);
      const doubleTargets = new Set(pageDouble ? [document.body] : []);
      const available = nodes.flatMap((node, index) => {
        // A listener on the whole list may handle clicks on controls,
        // rows or the background. Keep the controls' own write trials,
        // and give every other target a separate read-only trial.
        const control = node.closest(controls);
        const labelTarget = !control && node.closest('label')?.control;
        const direct = globalThis[name](node, pointer, true);
        const list =
          direct &&
          !control &&
          (node.matches('ul,ol,table,tbody,[role="list"],[role="grid"]') || node.querySelector(rows));
        const scope = list ? 'list' : direct && labelTarget ? 'label' : null;
        if (scope) {
          for (const type of pointer) if (globalThis[name](node, [type], true)) delegated.push(scope + ':' + type);
        }
        if (scope || clickTargets.has(node.parentElement)) clickTargets.add(node);
        const clickable = direct && !scope;
        const double = globalThis[name](node, ['dblclick'], true);
        if (double) delegated.push('local:dblclick');
        if (double || doubleTargets.has(node.parentElement)) doubleTargets.add(node);
        const probeClick = !control && !clickable && clickTargets.has(node);
        const probeDouble = doubleTargets.has(node);
        const actionable = node.matches(controls) || clickable;
        if ((!probeClick && !probeDouble && !actionable) || !shown(node)) return [];
        const activation = positions.get(control || labelTarget);
        if (targets.length <= maxActions && probeClick) targets.push({ index, activation });
        if (targets.length <= maxActions && probeDouble) {
          const item = !control && !labelTarget && node.closest(rows);
          const binding = item
            ? {
                targetRow: items.indexOf(item),
                targetId: item.getAttribute('data-record-id'),
                targetCount: items.length
              }
            : {};
          targets.push({ index, activation, doubleClick: true, ...binding });
        }
        if (!actionable || node.readOnly) return [];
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
            active: globalThis[name](node, ['change', 'input', 'blur', ...pointer]),
            form: node.form ? Array.from(globalThis.document.forms).indexOf(node.form) : null,
            required: !!node.required || node.getAttribute('aria-required') === 'true',
            maxLength: node.maxLength > 0 ? node.maxLength : undefined,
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
      if (targets.length > maxActions) return null;
      // Read-only lists may collapse or replace a placeholder on save.
      // The reopened view still has to retain the original saved items.
      if (!available.some(control => control.row >= 0)) return { available, keys: [], targets, delegated };
      // When any row has controls, include plain text rows too. Otherwise
      // one could acquire an action as another row appears on screen.
      // Button text belongs to the layout, not the item's identity.
      const parts = new Map(items.map(row => [row, [row.getAttribute('data-record-id')]]));
      const walker = document.createTreeWalker(document.body, globalThis.NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const node = walker.currentNode;
        const text = node.textContent.trim();
        const element = node.parentElement;
        if (!text || !element || element.closest('button,a,[role="button"],script,style,select,textarea')) continue;
        const key = parts.get(element.closest(rows));
        if (key && shown(element)) key.push(text);
      }
      const keys = [...parts.values()];
      for (const control of available) {
        if (control.row >= 0 && control.kind !== 'button') keys[control.row].push(control.value);
      }
      return { available, keys: keys.map(key => JSON.stringify(key)), targets, delegated };
    },
    { name, rows, controls, elements, maxActions }
  );
  if (!result) return null;
  rowKeys.set(result.available, result.keys);
  delegatedTargets.set(result.available, result.targets);
  delegatedEvents.set(result.available, result.delegated);
  return result.available;
}

// A view can insert text rows before a form, changing DOM indices. Compare
// controls in order, preserving duplicates and their form/row associations.
// Ignore the text we filled to exercise a conditional view handler.
export function controlLayout(controls) {
  return {
    controls: controls.map(({ index, value, ...control }) => control),
    delegated: delegatedEvents.get(controls)
  };
}

// Keep the identity and multiplicity of controls outside the list. A new
// row may repeat existing per-item actions, never introduce another action.
// The DOM index of a save form may change when rows are redrawn.
export function followUp(controls, next, action, repeat = false, views = undefined, initial = controls) {
  if (!next) return false;
  // A listener first added after a save had no read-only rehearsal.
  if (delegatedEvents.get(next)?.some(type => !delegatedEvents.get(controls)?.includes(type))) return false;
  const shape = ({ index, value, row, id, alternatives, testId, elementId, ...control }, key = undefined) => {
    // A row-specific accessible name can follow the same template as
    // every other row, e.g. "Remove Laundry". Only substitute the one
    // exact visible label, never arbitrary trailing words or the row id.
    if (key && control.kind === 'button') {
      const names = JSON.parse(key)
        .slice(1)
        .filter(part => typeof part === 'string');
      const named = /^(remove|delete|archive) (.+)$/i.exec(control.label);
      if (named && names.length === 1 && named[2] === names[0]) control.label = { verb: named[1] };
    }
    // Per-record checkboxes can carry a different id on each row.
    const identity = row >= 0 && control.kind === 'checkbox' ? control : { ...control, testId, elementId };
    return alternatives ? { ...identity, choices: [...alternatives, value].sort() } : identity;
  };
  const outside = controls.filter(c => c.row < 0);
  const byRow = list => {
    const groups = new Map();
    for (const control of list) {
      if (control.row < 0) continue;
      if (!groups.has(control.row)) groups.set(control.row, []);
      // A completed checkbox may lock after saving. The browser independently
      // verifies the same constraint on the previous release before accepting it.
      const locked =
        list === next &&
        action.kind === 'tick' &&
        action.after &&
        control.kind === 'checkbox' &&
        control.row === action.row &&
        control.position === action.position &&
        control.value &&
        control.disabled;
      groups
        .get(control.row)
        .push(shape(locked ? { ...control, disabled: false } : control, rowKeys.get(list)?.[control.row]));
    }
    return groups;
  };
  const layouts = byRow(controls);
  const updated = byRow(next);
  if (action.kind === 'add') {
    // Newly drawn rows can repeat the established controls. The original
    // rows must still occur in order, even when insertion is at the top.
    const withRows = (list, groups) => {
      const keys = rowKeys.get(list);
      return keys
        ? keys.map((key, index) => ({ key, layout: groups.get(index) }))
        : [...groups.values()].map(layout => ({ layout }));
    };
    const original = withRows(controls, layouts);
    if (rowKeys.has(controls)) for (const index of action.removedRows ?? []) original.splice(index, 1);
    // Removing or filtering the last visible row can leave the list
    // empty. The next Add may restore its already rehearsed controls.
    const known = [...(layouts.size ? layouts : byRow(initial)).values()];
    const duplicates = new Map();
    for (const { key, layout } of original) {
      if (key === undefined) continue;
      duplicates.set(key, duplicates.has(key) && !equal(duplicates.get(key), layout) ? null : layout);
    }
    let matched = 0;
    for (const row of withRows(next, updated)) {
      if (equal(row, original[matched])) matched++;
      // A new copy with the same visible identity cannot stand in for
      // a saved item whose buttons changed. Require one common layout.
      else if (duplicates.has(row.key)) {
        if (!equal(duplicates.get(row.key), row.layout)) return false;
      } else if (row.layout && !known.some(layout => equal(layout, row.layout))) return false;
    }
    if (matched !== original.length) return false;
  } else {
    // A tick can hide its own row. Never accept a newly revealed button
    // just because another row already had a button with the same label.
    const removed = ['remove', 'tick'].includes(action.kind) && updated.size === layouts.size - 1;
    for (const [row, layout] of updated) {
      const previous = removed && row >= action.row ? row + 1 : row;
      if (!equal(layout, layouts.get(previous))) return false;
    }
  }
  const moved = new Map();
  for (const control of next) {
    if (control.row < 0) {
      const index = outside.findIndex(c => equal(shape(c), shape(control)));
      if (index < 0) {
        const emptyPrompt =
          !updated.size && /^add (?:your |the )?first \p{L}[\p{L}\p{N}-]{0,39}$/iu.test(control.label);
        if (!views || control.kind !== 'button' || (!view.test(control.label) && !emptyPrompt) || control.disabled)
          return false;
        if (views.length >= maxActions || controls.some(c => c.row < 0 && equal(shape(c), shape(control))))
          return false;
        views.push(next.indexOf(control));
        continue;
      }
      moved.set(outside.splice(index, 1)[0].index, control.index);
    }
  }
  if (!repeat) return true;
  if (!moved.has(action.index) || action.inputs?.some(step => !moved.has(step.index))) return false;
  return {
    ...action,
    index: moved.get(action.index),
    inputs: action.inputs?.map(step => ({ ...step, index: moved.get(step.index) })),
    enterAt: moved.get(action.enterAt),
    supplied: undefined
  };
}

// Newly revealed view buttons get no write authority. The caller keeps
// the route in read mode throughout, including while delayed handlers run.
export async function inspectFollowUp(page, scan, controls, action, repeat = false, initial = controls) {
  const views = [];
  let next = await scan();
  const result = followUp(controls, next, action, repeat, views, initial);
  if (!result) return false;
  for (const position of views) {
    const layout = controlLayout(next);
    await page.locator(elements).nth(next[position].index).click();
    await page.waitForTimeout(500);
    next = await scan();
    if (!next || !equal(layout, controlLayout(next))) return false;
  }
  // A read-only view can redraw the screen. Use current positions for
  // the next interaction, keeping its original identity.
  return views.length ? followUp(controls, next, action, repeat, [], initial) : result;
}

// A double click may open one prefilled title editor in that same row.
// Keep the initial gesture and typing read-only. Only a verified Enter
// binding gets one ordinary edit trial on the disposable copy.
export async function inspectRename(page, controls, next, action, initial, hooks) {
  const { targetRow: row, targetId, targetCount } = action;
  const items = initial.rows.filter(item => item.item);
  const item = items[row];
  if (
    !action.doubleClick ||
    items.length !== targetCount ||
    !item ||
    item.title < 0 ||
    next.length !== controls.length + 1
  )
    return false;
  const before = item.canonicalWords[item.title];
  const fields = next.filter(c => c.row === row && c.kind === 'text');
  if (fields.length !== 1 || !before || item.words[item.title] !== before) return false;
  const field = fields[0];
  if (field.value !== before || field.id !== targetId || field.disabled || field.form !== null || field.active)
    return false;
  const position = next.indexOf(field);
  const layout = controlLayout(next);
  layout.controls.splice(position, 1);
  if (!equal(layout, controlLayout(controls)) || (hooks.inert && field.enter)) return false;
  const after = ('R' + randomBytes(6).toString('hex')).slice(0, field.maxLength);
  if (after === before || initial.titles?.includes(after)) return false;
  const editor = page.locator(elements).nth(field.index);
  await editor.click();
  await editor.fill(after);
  const intact = async () => {
    const current = await hooks.scan();
    return current?.[position]?.value === after && equal(controlLayout(current), controlLayout(next));
  };
  if (!(await intact())) return false;
  if (!field.enter) {
    await editor.press('Enter');
    await editor.blur();
    await page.waitForTimeout(500);
    return (await intact()) && (hooks.inert || (await hooks.confirmInert()));
  }
  const rename = { ...field, kind: 'edit', submit: true, rename: true, before, supplied: after };
  if (!(await hooks.attempt(rename)) || !(await hooks.settled())) return false;
  hooks.read();
  const closed = async () => {
    const current = await hooks.scan();
    return current?.length === controls.length && followUp(controls, current, rename);
  };
  if (!(await closed())) return false;
  const reopened = await hooks.reopen([after]);
  return (
    !!reopened &&
    (await closed()) &&
    reopenedSave(initial, reopened, rename, { kind: 'edit', after }, undefined) &&
    equal(reopened.rows.filter(item => item.item)[row].words, item.words.with(item.title, after))
  );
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
    if (matches.length > maxActions) return [];
  }
  if (!matches.length && fields.length === 1 && text(fields[0]) && save.test(button.label))
    matches.push([{ index: fields[0].index, action: 'fill', primary: true, value: '' }]);
  return matches;
}

export function saveActions(all, tasks, initial, onLimit = undefined) {
  /** @returns {false} */
  const limit = () => {
    onLimit?.();
    return false;
  };
  if (!all) return false;
  const fields = all.filter(c => c.kind !== 'button');
  const items = initial.rows.filter(r => r.item);
  const actions = [];
  // Give each delegated target a fresh read-only rehearsal, including
  // the populated form variant below. A click may navigate or redraw.
  for (const target of delegatedTargets.get(all) ?? []) {
    if (actions.length >= maxActions) return limit();
    actions.push({ kind: 'view', delegated: true, ...target, row: -1, form: null });
  }
  const covered = new Set();
  for (const button of all.filter(c => c.kind === 'button')) {
    if (actions.length >= maxActions) return limit();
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
          maxLength: field.maxLength,
          supplied: primary.value
        };
        actions.push(click);
        for (const step of inputs) {
          if (form.find(c => c.index === step.index).enter)
            actions.push({
              ...click,
              enterAt: step.index,
              optionalEnter: click.kind === 'add' && button.form === null
            });
          if (actions.length > maxActions) return limit();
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
      if (actions.length > maxActions) return limit();
    }
  }
  for (const field of fields) {
    if (field.disabled || covered.has(field.index)) continue;
    if (actions.length >= maxActions && (field.enter || field.active)) return limit();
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
      if (actions.length + field.alternatives.length > maxActions) return limit();
      for (const after of field.alternatives) actions.push({ ...field, kind: 'select', before: field.value, after });
    } else if (text(field) && field.value) actions.push({ ...field, kind: 'edit', before: field.value });
    else return false;
  }
  // Only isolate a native activation actually exercised by a click on
  // another copy. Never suppress an unknown or hidden control's action.
  const clicks = new Set(
    actions
      .filter(a => !a.delegated && a.enterAt === undefined && (a.inputs || a.kind === 'tick' || a.kind === 'remove'))
      .map(a => a.index)
  );
  for (const action of actions) {
    if (action.delegated && clicks.has(action.activation)) action.isolate = true;
  }
  // Keep the approved example itself, then probe other paths on separate
  // copies. Exceeding the trial budget must hold the update, not sample it.
  const titles = new Set(initial.titles ?? []);
  for (const item of items) {
    const word = item.canonicalWords[item.title] ?? (item.canonicalWords.length === 1 && item.canonicalWords[0]);
    if (word) titles.add(word);
  }
  // Distinct write controls and input variants each have their own budget.
  // Never trade coverage of an existing row for a larger sample of titles.
  if (actions.length > maxActions) return limit();
  const maxTrials = actions.length + maxActions;
  const trials = [];
  for (const action of actions) {
    trials.push(action.kind === 'add' && titles.has(action.supplied) ? { ...action, collision: true } : action);
    if (action.kind !== 'add') continue;
    // Keep an approved collision above. Start the session trials with
    // a fresh title so an existing duplicate rule cannot mask later writes.
    if (action.row < 0)
      trials.push({ ...action, supplied: titles.has(action.supplied) ? undefined : action.supplied, repeat: true });
    // A saved title may predate the field's declared input limit. Probe
    // the text a user can actually enter. Keep approved examples exact.
    const fillable = action.maxLength ? new Set([...titles].map(t => t.slice(0, action.maxLength))) : titles;
    for (const title of fillable) {
      if (title !== action.supplied) trials.push({ ...action, supplied: title, collision: true });
      if (trials.length > maxTrials) return limit();
    }
    const omitted = new Map();
    const variants = [];
    for (const step of action.inputs ?? []) {
      const field = fields.find(c => c.index === step.index);
      if (step.primary || field.required) continue;
      if (step.action === 'fill') omitted.set(step, { ...step, value: '' });
      if (step.action === 'select') {
        // Leaving the default alone doesn't fire a change event. Also try
        // choosing a blank option explicitly when the default isn't blank.
        omitted.set(step, { ...step, omit: true });
        if (field.value && field.alternatives?.includes('')) variants.push(new Map([[step, { ...step, value: '' }]]));
      }
    }
    for (const pair of omitted) variants.push(new Map([pair]));
    if (omitted.size > 1) variants.push(omitted);
    if (trials.length + variants.length > maxTrials) return limit();
    for (const variant of variants)
      trials.push({ ...action, optional: true, inputs: action.inputs.map(step => variant.get(step) ?? step) });
  }
  return trials.length <= maxTrials ? trials : limit();
}

// A container's centre is often occupied by a child button. Never click
// that child in place of the delegated target. Prefer a real mouse event
// and exercise wrappers with no exposed surface directly as well.
async function clickDelegated(page, { index, doubleClick, isolate }) {
  // Locator-based scrolling installs extra window listeners that would
  // be mistaken for new delegated actions in the next inventory.
  const key = isolate && probeKeys.get(page);
  const point = await page.evaluate(
    ({ index, elements, doubleClick, key }) => {
      const { document, PointerEvent, MouseEvent } = globalThis;
      const node =
        index === -2
          ? document.documentElement
          : index === -1
            ? document.body
            : document.querySelectorAll(elements)[index];
      node.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      if (key) globalThis[key](node, doubleClick);
      for (const box of node.getClientRects()) {
        for (const x of [box.left + box.width / 2, box.left + 1, box.right - 1]) {
          for (const y of [box.top + box.height / 2, box.top + 1, box.bottom - 1]) {
            if (document.elementFromPoint(x, y) === node) return { x, y };
          }
        }
      }
      const events = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'];
      if (doubleClick) events.push(...events, 'dblclick');
      for (const type of events) {
        const Event = type.startsWith('pointer') ? PointerEvent : MouseEvent;
        node.dispatchEvent(new Event(type, { bubbles: true, cancelable: true, detail: type === 'dblclick' ? 2 : 1 }));
      }
      return null;
    },
    { index, elements, doubleClick, key }
  );
  if (point) {
    if (doubleClick) await page.mouse.dblclick(point.x, point.y);
    else await page.mouse.click(point.x, point.y);
  }
  return !key || page.evaluate(key => globalThis[key]?.(), key);
}

export async function trySave(page, action, initial, start) {
  const { kind, before, row, id, inputs, supplied } = action;
  const after =
    inputs || ['add', 'edit'].includes(kind)
      ? supplied && supplied !== before
        ? supplied
        : action.maxLength
          ? randomBytes(7).toString('hex').slice(0, action.maxLength)
          : 'Trial ' + randomBytes(4).toString('hex')
      : action.after;
  const item = initial.rows.filter(r => r.item)[row];
  if (row >= 0 && !item) return false;
  start({ kind, before, after, item, id, row, items: initial.rows.filter(r => r.item) });
  const locate = index => page.locator(elements).nth(index);
  const target = locate(action.index);
  if (inputs) {
    for (const step of inputs) {
      if (step.omit) continue;
      const field = locate(step.index);
      if (step.action === 'fill') await field.fill(step.primary ? after : step.value);
      else if (step.action === 'select') await field.selectOption(step.value);
      else await field.setChecked(step.action === 'check');
    }
    if (action.delegated) return clickDelegated(page, action);
    if (action.enterAt !== undefined) await locate(action.enterAt).press('Enter');
    else await target.click();
  } else if (action.delegated) return clickDelegated(page, action);
  else if (kind === 'edit' || kind === 'add') {
    if (!action.rename) await target.fill(after);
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
