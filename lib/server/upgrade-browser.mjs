import { randomBytes } from 'node:crypto';
import { goalHeaders } from '../goal-deployment.mjs';

import { compareDisplay, hidesAfterTick, visibleCount } from './upgrade-display.mjs';
import { observeReads, readNotices } from './upgrade-view.mjs';
import { proveOrder } from './upgrade-order.mjs';
import { compareAddFormat } from './upgrade-format.mjs';
import {
  controlLayout,
  followUp,
  inspectFollowUp,
  inspectRename,
  inventory,
  reopenedSave,
  saveActions,
  trySave,
  watchInputs
} from './upgrade-save.mjs';
import { isDeepStrictEqual as equal } from 'node:util';

const origin = 'https://upgrade.invalid';
const blocked = () => Error('Private compatibility check unavailable.');

function transitions(initial, actions, collections) {
  const rows = initial.rows.filter(row => row.item);
  const distinct = action => {
    const words = rows[action.row]?.canonicalWords;
    return words?.length && rows.filter(row => equal(row.canonicalWords, words)).length === 1;
  };
  // Use two independently identifiable saved rows. When a list is sorted,
  // adding an entry can move either control to a different DOM position.
  const plans = [];
  const ticks = actions.filter(a => a.kind === 'tick' && a.after).reverse();
  if (ticks.length > 1) plans.push({ action: ticks[0], sequence: ticks.slice(1) });
  const reversible = actions.filter(action => action.kind === 'tick' && distinct(action));
  const tick = reversible.find(action => action.after) ?? reversible[0];
  const removes = actions.filter(action => action.kind === 'remove' && distinct(action));
  const second = removes.find(action => action.row !== removes[0].row);
  const remove = tick && removes.find(action => action.row !== tick.row);
  // A list can start entirely unchecked. Exercise the opposite direction
  // on the same saved item while that checkbox is still available.
  if (tick)
    plans.push({ action: tick, sequence: [{ ...tick, before: tick.after, after: tick.before, reverse: true }] });
  for (const add of actions.filter(a => a.kind === 'add' && a.repeat)) {
    if (remove) plans.push({ action: add, sequence: [tick, remove, add] });
    if (rows.length >= 3 && second) plans.push({ action: removes[0], sequence: [second, add] });
    if (collections) plans.push({ action: add, sequence: ['same-title'] });
    for (const kind of ['tick', 'remove']) {
      const action = actions.find(a => a.kind === kind);
      if (action) plans.push({ action, sequence: [add] });
    }
  }
  return plans;
}

function failedCheck(action, sequence) {
  if (action.repeat) return sequence.length && sequence[0] !== 'same-title' ? 'mixed' : 'repeat';
  if (!sequence.length) return action.kind;
  if (sequence.at(-1).kind !== 'add') return 'ticks';
  return action.kind === 'remove' ? 'removeAdd' : 'tickAdd';
}

export async function inspectUpgrade(
  release,
  snapshot,
  signal = new AbortController().signal,
  previous = undefined,
  options = undefined
) {
  const salt = randomBytes(32).toString('hex');
  const tasks = options?.tasks ?? [];
  const before = previous && (await trial(previous.release, previous.snapshot, signal, salt, 'convert', tasks));
  const after = await trial(
    release,
    snapshot,
    signal,
    salt,
    previous ? 'convert' : 'read',
    previous ? tasks : undefined,
    options?.brief,
    previous && { ...previous, baseline: before },
    options?.onHold
  );
  if (!previous) return !!after && (!after.hasContent || visibleCount(after.rows) > 0);
  return compareDisplay(before?.initial, after, options);
}

// A candidate without a key listener has no Enter trial of its own.
// Match each original shortcut once, independently of other save buttons.
// Only an inert shortcut (e.g. Escape alone) may disappear.
async function keepsShortcuts(before, after, confirmRefusal) {
  const shortcuts = list => (list || []).filter(a => (a.repeat && a.enterAt !== undefined) || a.submit);
  const current = shortcuts(after);
  const field = a => a.inputs?.findIndex(step => step.index === a.enterAt);
  for (const old of shortcuts(before)) {
    const index = current.findIndex(
      a => a.kind === old.kind && a.testId === old.testId && a.elementId === old.elementId && field(a) === field(old)
    );
    if (index >= 0) {
      current.splice(index, 1);
      continue;
    }
    if (!old.optionalEnter) return false;
    const value = old.supplied || ('Trial ' + randomBytes(4).toString('hex')).slice(0, old.maxLength);
    if (!(await confirmRefusal(old, [], [value], []))) return false;
  }
  return true;
}

async function trial(
  release,
  snapshot,
  signal,
  salt,
  phase,
  tasks = undefined,
  brief = undefined,
  previous = undefined,
  onHold = undefined
) {
  const deadline = new AbortController();
  const timeout = AbortSignal.any([signal, deadline.signal]);
  let timer = setTimeout(() => deadline.abort(), 30000);
  let browser;
  const stop = () => browser?.close().catch(() => {});
  timeout.addEventListener('abort', stop, { once: true });
  try {
    if (timeout.aborted || process.env.PWDEBUG || /(?:pw:|\*)/.test(process.env.DEBUG ?? '')) throw blocked();
    const { chromium } = await import('playwright-core');
    browser = await chromium.launch({
      ...(process.platform === 'linux' ? { executablePath: '/usr/bin/chromium' } : { channel: 'chrome' }),
      headless: true,
      chromiumSandbox: true,
      timeout: 15000,
      args: [
        '--host-resolver-rules=MAP * ~NOTFOUND',
        '--disable-background-networking',
        '--disable-crash-reporter',
        '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'
      ]
    });
    if (timeout.aborted) throw blocked();
    const result = await inspectPage(browser, release, snapshot, timeout, salt, phase, tasks, undefined);
    if (!previous || !result) return result;
    const replay = plan =>
      previous.snapshot.rehearse(old =>
        inspectPage(browser, previous.release, old, timeout, salt, 'reopen', tasks, plan)
      );
    const inspect = (copy, action) =>
      compareAddFormat(
        action,
        plan => inspectPage(browser, release, copy, timeout, salt, 'reopen', tasks, plan),
        replay
      );
    const { initial, actions, overLimit } = result;
    if (!actions) {
      onHold?.(overLimit ? 'limit' : 'controls');
      return false;
    }
    // A large list requires more independent browser sessions. Allow time
    // for the whole plan, keeping the worker pool and overall work bounded.
    clearTimeout(timer);
    // A visible refusal needs two full save windows (candidate and live
    // copy). Budget for these in batches across the four workers.
    const refusals = actions.filter(a => a.collision || a.optional || a.optionalEnter || a.repeat);
    const budget = 30000 + 1250 * actions.length + 8000 * Math.ceil(refusals.length / 4);
    timer = setTimeout(() => deadline.abort(), Math.min(300000, budget));
    const order = await proveOrder(initial, transform =>
      snapshot.rehearse(copy => inspectPage(browser, release, copy, timeout, salt, 'read', undefined, { transform }))
    );
    const confirmRefusal = (action, notice, inputs, sequence) => replay({ action, notice, inputs, sequence });
    if (!(await keepsShortcuts(previous.baseline?.actions, actions, confirmRefusal))) {
      onHold?.('keyboard');
      return false;
    }
    // A non-form key listener may handle Escape alone. Probe Enter with
    // real input before requiring it as a save in a mixed session.
    const enter = actions.filter(a => a.repeat && a.optionalEnter);
    const unused = new Set();
    for (const action of enter) {
      const passed = await snapshot.rehearse(copy =>
        inspect(copy, {
          initial,
          action,
          brief,
          sequence: [],
          order,
          confirmRefusal,
          onUnused: () => unused.add(action)
        })
      );
      if (!passed) {
        onHold?.('keyboard');
        return false;
      }
    }
    const plans = [
      ...transitions(
        initial,
        actions.filter(a => !unused.has(a)),
        snapshot.collections.length
      ),
      ...actions.filter(a => !enter.includes(a)).map(action => ({ action, sequence: [] }))
    ];
    let index = 0,
      failed = false;
    async function worker() {
      while (!failed && index < plans.length) {
        const { action, sequence } = plans[index++];
        const plan = { initial, action, brief, sequence, order, confirmRefusal, replay };
        let prompted = false;
        const passed = await snapshot.rehearse(copy => inspect(copy, { ...plan, onConfirm: () => (prompted = true) }));
        if (!passed && !failed) {
          failed = true;
          onHold?.(failedCheck(action, sequence));
        } else if (prompted && !sequence.length && !failed) {
          // Each remove control has its own single-action trial. Exercise
          // Cancel on a fresh copy and inspect the next ordinary save.
          const cancelled = await snapshot.rehearse(copy => inspect(copy, { ...plan, cancel: true }));
          if (!cancelled && !failed) {
            failed = true;
            onHold?.('cancel');
          }
        }
      }
    }
    const workers = await Promise.allSettled(Array.from({ length: Math.min(4, plans.length) }, worker));
    if (workers.some(w => w.status === 'rejected') || timeout.aborted) throw blocked();
    return !failed && initial;
  } finally {
    clearTimeout(timer);
    timeout.removeEventListener('abort', stop);
    if (browser) await browser.close().catch(() => {});
  }
}

async function inspectPage(browser, release, snapshot, timeout, salt, phase, tasks, trial) {
  const name = 'check' + randomBytes(16).toString('hex');
  const written = new Set();
  let edit,
    emptyCollection,
    saved = false,
    counted = false,
    failed = false,
    ready = false;
  const reject = () => {
    failed = true;
  };
  const context = await browser.newContext({ offline: true, serviceWorkers: 'block', acceptDownloads: false });
  try {
    if (tasks) await context.addInitScript(watchInputs, name + 'inputs');
    await context.addInitScript(observeReads, { name, state: snapshot.state, collections: snapshot.collections, salt });
    context.on('weberror', reject);
    // Chromium can discard an unread response body on navigation. Only
    // tolerate this for a write the isolated API has already read back.
    const committed = new WeakSet();
    context.on('response', response => {
      if (response.status() === 200 && response.request().method() !== 'GET') committed.add(response.request());
    });
    context.on('requestfailed', request => {
      if (!committed.has(request) || request.failure()?.errorText !== 'net::ERR_ABORTED') reject();
    });
    context.on('console', message => {
      if (message.type() === 'error') reject();
    });
    await context.routeWebSocket('**/*', ws => {
      reject();
      return ws.close();
    });
    await context.route('**/*', async route => {
      try {
        const request = route.request(),
          url = new URL(request.url()),
          path = url.pathname;
        if (
          timeout.aborted ||
          failed ||
          (request.method() !== 'GET' &&
            !(
              ((phase !== 'read' && request.method() === 'PUT') ||
                (phase === 'save' && request.method() === 'DELETE' && edit?.kind === 'remove')) &&
              path.startsWith('/api/') &&
              !url.search
            )) ||
          url.origin !== origin ||
          url.username ||
          url.password
        )
          throw blocked();
        if (path.startsWith('/api/')) {
          const collection = /^\/api\/records\/[a-z][a-z0-9_-]{0,31}$/.test(path);
          if (
            !collection &&
            (url.search ||
              !/^\/api\/(?:state|health|access|observations|records(?:\/[a-z][a-z0-9_-]{0,31}\/[a-z0-9][a-z0-9_-]{0,63})?)$/.test(
                path
              ))
          )
            throw blocked();
          const convert = request.method() !== 'GET';
          const addCounter =
            phase === 'save' &&
            edit?.kind === 'add' &&
            path === '/api/state' &&
            request.method() === 'PUT' &&
            saved &&
            written.has(path) &&
            !counted;
          if (convert) {
            if (request.headers()['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json')
              throw blocked();
            if (addCounter) counted = true;
            else if (written.has(path) || written.size >= (phase === 'save' ? 1 : 128)) throw blocked();
            written.add(path);
          }
          const response = convert
            ? await snapshot.write(path, request.postDataBuffer(), phase, edit, request.method(), addCounter)
            : await snapshot.handle(new Request(origin + path + url.search, { signal: timeout }));
          if (response.status !== 200) throw blocked();
          if (request.method() === 'DELETE') {
            // An empty final page is not proof that the collection is empty.
            // Query from the start on this branch after the verified archive.
            const group = path.split('/')[3];
            const active = await snapshot.handle(new Request(origin + '/api/records/' + group, { signal: timeout }));
            if (!active.ok) throw blocked();
            const { items, next } = await active.json();
            if (!items.length && next === null) emptyCollection = group;
          }
          if (convert && phase === 'save') saved = true;
          const transform = !convert && trial?.transform && (path === '/api/state' || path.startsWith('/api/records/'));
          await route.fulfill({
            headers: goalHeaders,
            contentType: 'application/json',
            body: transform
              ? Buffer.from(JSON.stringify(trial.transform(path, await response.json())))
              : Buffer.from(await response.arrayBuffer())
          });
        } else {
          const asset = release.files.get(path.endsWith('/') ? path + 'index.html' : path);
          if (!asset) throw blocked();
          await route.fulfill({ headers: goalHeaders, contentType: asset[0], body: Buffer.from(asset[1], 'base64') });
        }
      } catch {
        reject();
        await route.abort().catch(() => {});
      }
    });
    const page = await context.newPage();
    context.on('page', reject);
    page.on('crash', reject);
    page.on('download', reject);
    let dismissed = false;
    page.on('dialog', dialog => {
      if (edit?.kind === 'remove' && dialog.type() === 'confirm') {
        if (phase === 'save') {
          trial.onConfirm?.();
          return dialog.accept().catch(reject);
        }
        if (trial?.cancel && phase === 'read' && !dismissed) {
          dismissed = true;
          return dialog.dismiss().catch(reject);
        }
      }
      reject();
      return dialog.dismiss().catch(() => {});
    });
    ready = true;
    page.setDefaultTimeout(4000);
    async function open(afterSave = []) {
      written.clear();
      await page.goto(origin + '/', { timeout: 10000 });
      const usable = () =>
        page.evaluate(({ key, afterSave, emptyCollection }) => globalThis[key]?.(afterSave, emptyCollection), {
          key: name,
          afterSave,
          emptyCollection
        });
      const deadline = Date.now() + 4000;
      let opened = false;
      while (!failed && Date.now() < deadline) {
        const result = await usable();
        if (!opened && (!result || !result.rows.length)) {
          const show = page.getByRole('button', { name: /^(?:show|view|open|see)\b/i });
          if ((await show.count()) === 1 && (await show.isEnabled())) {
            opened = true;
            phase = 'read';
            await show.click();
            continue;
          }
        }
        if (result) {
          await page.waitForTimeout(500);
          const evidence = await usable();
          if (!failed && !timeout.aborted && Array.isArray(evidence?.rows)) return evidence;
        }
        await page.waitForTimeout(100);
      }
      return false;
    }
    const initial = await open();
    if (!initial || !tasks) return initial;
    if (written.size) {
      phase = 'reopen';
      const restored = await open();
      if (!restored || !equal(restored.rows, initial.rows)) return false;
    }
    const scan = () => inventory(page, name + 'inputs');
    const controls = await scan();
    let overLimit = false;
    const actions = saveActions(controls, tasks, initial, () => {
      overLimit = true;
    });
    if (!trial) return !failed && { initial, actions, overLimit };
    // When the previous version has no double-click binding at all,
    // an inert new field cannot have replaced a working rename.
    if (trial.inert && actions && !actions.some(action => action.doubleClick))
      return !failed && equal(trial.initial.rows, initial.rows);
    if (
      !actions ||
      (!trial.notice && !equal(trial.initial.rows, initial.rows)) ||
      !actions.some(action => equal(action, trial.action))
    )
      return false;
    const attempt = (action, view = initial, readOnly = false) =>
      trySave(page, trial.format?.supply(action) ?? action, view, change => {
        edit = { ...change, order: trial.order };
        trial.format?.watch(edit);
        counted = false;
        saved = false;
        phase = change.kind === 'view' || readOnly ? 'read' : 'save';
        written.clear();
      });
    const refusal =
      trial.action.collision ||
      trial.action.optional ||
      trial.action.optionalEnter ||
      (trial.action.kind === 'tick' && !trial.action.after);
    const priorNotice = refusal ? await readNotices(page) : [];
    const sameTitle = trial.sequence[0] === 'same-title';
    const supplied = trial.inputs?.[0];
    const first = supplied ? { ...trial.action, supplied } : trial.action;
    if (!(await attempt(first, initial, trial.cancel || trial.inputs?.length === 1))) return false;
    if (trial.cancel) {
      await page.waitForTimeout(500);
      if (!dismissed || failed || written.size) return false;
      const current = await page.evaluate(key => globalThis[key](), name);
      const next = await scan();
      if (
        !next ||
        failed ||
        !equal(initial.rows, current?.rows) ||
        !equal(controlLayout(controls), controlLayout(next))
      )
        return false;
      // The list can look unchanged while its in-memory copy has lost
      // the cancelled row. Do not reload before committing the next add.
      const add = actions.find(a => a.repeat && a.enterAt === undefined);
      if (!add) return true;
      const subsequent = followUp(controls, next, add, true, []);
      if (!subsequent || !(await attempt(subsequent)) || !(await settled()) || !(await check(next, add))) return false;
      phase = 'reopen';
      const reopened = await open(trial.format?.saved([edit.after]) ?? [edit.after]);
      return (
        !!reopened && !!(await check(next, add)) && reopenedSave(initial, reopened, add, edit, trial.brief) && !failed
      );
    }
    if (edit.kind === 'view') {
      await page.waitForTimeout(500);
      const next = await scan();
      if (failed || !next) return false;
      if (equal(controlLayout(controls), controlLayout(next))) return true;
      return (
        (await inspectRename(page, controls, next, trial.action, initial, {
          attempt,
          settled,
          scan,
          read: () => {
            phase = 'read';
          },
          reopen: values => {
            phase = 'reopen';
            return open(values);
          },
          inert: trial.inert,
          confirmInert: () => trial.replay({ initial, action: trial.action, sequence: [], inert: true })
        })) && !failed
      );
    }
    async function settled() {
      const end = Date.now() + 4000;
      while (!failed && !saved && Date.now() < end) await page.waitForTimeout(50);
      if (!saved || failed) return false;
      await page.waitForTimeout(500);
      return !failed;
    }
    async function confirmedRefusal(before, prior, committed = []) {
      // Only a visible, unchanged validation rule can explain a missing
      // save. Check the same input on a separate copy of the live version.
      // Only a non-form key may do nothing on both versions. Attempted
      // writes and newly refused inputs still fail.
      if (failed || written.size || timeout.aborted) return false;
      const message = (await readNotices(page)).filter(text => text.trim() && !prior.includes(text));
      const unchanged = await scan();
      if (edit.kind === 'tick' && !equal(before, unchanged)) return false;
      const keyOnly = trial.action.optionalEnter && !committed.length;
      if ((!keyOnly && !message.length) || !unchanged || !equal(controlLayout(before), controlLayout(unchanged)))
        return false;
      const inputs = [...committed, edit.after];
      if (trial.notice) return equal(inputs, trial.inputs) && equal(message, trial.notice) && !failed;
      phase = 'read';
      if (!(await trial.confirmRefusal(trial.action, message, inputs, trial.sequence)) || failed || written.size)
        return false;
      if (keyOnly) trial.onUnused?.();
      return true;
    }
    if (!(await settled())) return !!refusal && (await confirmedRefusal(controls, priorNotice));
    if (trial.inputs?.length === 1) return false;
    const savedValues = [edit.after];
    async function check(known, action, repeat = false) {
      phase = 'read';
      const result = await inspectFollowUp(page, scan, known, action, repeat, controls);
      return !failed && result;
    }
    const repeated = trial.action.repeat && (!trial.sequence.length || sameTitle);
    let next = await check(controls, trial.action, repeated);
    if (!next) return false;
    const completed = trial.action.kind === 'tick' && trial.action.after && !trial.sequence.length;
    const locked = async () => {
      const current = await scan();
      if (!current) throw blocked();
      return current.some(
        c =>
          c.kind === 'checkbox' &&
          c.row === trial.action.row &&
          c.position === trial.action.position &&
          c.value &&
          c.disabled
      );
    };
    const lockedAfterSave = completed && (await locked());
    if (repeated) {
      // Do not reload or supply a fresh revision. Exercise the app's own
      // in-memory state after the first commit in this browser session.
      const count = sameTitle ? 2 : 3;
      for (let i = 1; i < count; i++) {
        const previous = await scan();
        const notices = await readNotices(page);
        // A validation rule can depend on the input length or the number
        // of entries. Replay every preceding successful input on the old
        // copy and forbid a write only at the exact step that was refused.
        if (trial.inputs) next.supplied = trial.inputs[i];
        else if (sameTitle) next.supplied = savedValues[0];
        else if (i === 2) {
          const longerTitle = randomBytes(4).toString('hex') + ' reminder for next week';
          next.supplied = longerTitle.slice(0, next.maxLength);
        }
        const mustRefuse = trial.inputs?.length === i + 1;
        if (!previous || !(await attempt(next, initial, mustRefuse))) return false;
        if (!(await settled())) {
          if (!(await confirmedRefusal(previous, notices, savedValues))) return false;
          break;
        }
        if (mustRefuse) return false;
        savedValues.push(edit.after);
        next = await check(controls, trial.action, i + 1 < count);
        if (!next) return false;
      }
    }
    let last = trial.action,
      previousControls = controls;
    const deferred = [];
    if (!repeated)
      for (const step of trial.sequence) {
        const beforeLast = previousControls;
        previousControls = await scan();
        if (!previousControls) return false;
        const view = await page.evaluate(key => globalThis[key](), name);
        if (!view) return false;
        // A list may defer verified removals or filtering until Add
        // redraws the list. Never exempt unrelated rows.
        const canHide = last.kind === 'remove' || (last.kind === 'tick' && hidesAfterTick(trial.brief, last.after));
        if (!equal(controlLayout(beforeLast), controlLayout(previousControls))) deferred.length = 0;
        else if (canHide) deferred.push(last.row);
        if (step.kind === 'add') {
          const outside = list => list.filter(c => c.row < 0);
          last = followUp(outside(controls), outside(previousControls), step, true, []);
          if (last && deferred.length) last = { ...last, removedRows: deferred.toSorted((a, b) => b - a) };
        } else if (trial.action.kind === 'add' || step.kind === 'remove' || step.reverse) {
          const target = initial.rows.filter(r => r.item)[step.row];
          const items = view.rows.filter(r => r.item);
          const matches = items.filter(item => equal(item.canonicalWords, target.canonicalWords));
          if (step.reverse && !matches.length && hidesAfterTick(trial.brief, step.before)) break;
          if (matches.length !== 1) return false;
          const row = items.indexOf(matches[0]);
          const selected = previousControls.filter(
            c =>
              c.row === row &&
              c.kind === (step.kind === 'tick' ? 'checkbox' : 'button') &&
              c.position === step.position &&
              c.label === step.label
          );
          if (selected.length !== 1 || (step.kind === 'tick' && selected[0].value !== step.before)) return false;
          if (step.reverse && selected[0].disabled) {
            // No second action ran. Compare the reopened checkbox with the
            // controls from before the tick, as in its standalone trial.
            if (trial.notice) return false;
            previousControls = beforeLast;
            break;
          }
          last = { ...step, row, index: selected[0].index };
        } else {
          // Work from the last row up. A completed entry can disappear
          // from the visible list without moving the pending earlier rows.
          const current = previousControls.find(
            c => c.kind === 'checkbox' && c.row === step.row && c.position === step.position
          );
          if (!current || current.value !== step.before) return false;
          last = { ...step, index: current.index };
        }
        const notices = step.reverse && (await readNotices(page));
        if (!last || !(await attempt(last, view, !!(step.reverse && trial.notice)))) return false;
        if (!(await settled())) {
          if (!step.reverse || !(await confirmedRefusal(previousControls, notices, savedValues))) return false;
          break;
        }
        if ((step.reverse && trial.notice) || !(await check(previousControls, last))) return false;
        savedValues.push(edit.after);
      }
    phase = 'reopen';
    const reopened = await open(
      (trial.format?.saved(savedValues) ?? savedValues).filter(value => typeof value === 'string')
    );
    if (!reopened || !(await check(previousControls, last))) return false;
    if (completed) {
      const state = [lockedAfterSave, await locked()];
      if (trial.locked) {
        if (!equal(state, trial.locked)) return false;
      } else if (
        state.some(Boolean) &&
        !(await trial.replay({ initial, action: trial.action, sequence: [], locked: state, brief: trial.brief }))
      )
        return false;
    }
    if (!repeated && trial.sequence.length) return !failed && (edit.kind !== 'add' || reopened.sawSave);
    return reopenedSave(initial, reopened, trial.action, edit, trial.brief) && !failed;
  } catch {
    if (!ready || timeout.aborted) throw blocked();
    return false;
  } finally {
    await context.close().catch(() => {});
  }
}
