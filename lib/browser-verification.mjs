import { layoutSample, recordLayout } from './goal-layout.mjs';
import { privateConflicts } from './browser-conflicts.mjs';
import { calendarMinutes } from '../public/customer-examples.js';
import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fail, text } from './store.mjs';
const object = v => v && typeof v === 'object' && !Array.isArray(v);
const actions = [
  'click',
  'fill',
  'select',
  'press',
  'check',
  'uncheck',
  'visible',
  'hidden',
  'text',
  'count',
  'value',
  'focused',
  'enabled',
  'disabled',
  'screenshot',
  'reload'
];
export const goalStepLimit = 96;
const customerControls = ['nextDay', 'secondSession', 'firstSession'];
export function browserProfile(b, relativePath, goal = false, customer = false) {
  const limit = goal ? goalStepLimit : 40;
  if (!object(b) || !Array.isArray(b.steps) || !b.steps.length || b.steps.length > limit)
    throw fail('Browser checks need 1–' + limit + ' steps.');
  if (Boolean(b.url) === Boolean(b.webRoot)) throw fail('Choose either a local URL or a static web root.');
  if (b.url) {
    let u;
    try {
      u = new URL(b.url);
    } catch {
      throw fail('Enter a loopback HTTP test URL.');
    }
    if (u.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) || u.username || u.password)
      throw fail('Browser test URLs must use loopback HTTP without embedded credentials.');
  }
  const viewports = b.viewports ?? [{ name: 'desktop', width: 1100, height: 800 }];
  if (
    !Array.isArray(viewports) ||
    !viewports.length ||
    viewports.length > 2 ||
    viewports.some(
      v =>
        !object(v) ||
        !/^[a-z][a-z0-9-]{0,19}$/.test(v.name) ||
        !Number.isInteger(v.width) ||
        v.width < 320 ||
        v.width > 1920 ||
        !Number.isInteger(v.height) ||
        v.height < 320 ||
        v.height > 1200
    ) ||
    new Set(viewports.map(v => v.name)).size !== viewports.length
  )
    throw fail('Use 1–2 named viewports, 320–1920 pixels wide and 320–1200 high.');
  const mocks = b.mocks ?? [];
  if (!Array.isArray(mocks) || mocks.length > 8) throw fail('Use up to eight local response mocks.');
  const normalizedMocks = mocks.map(m => {
    if (
      !object(m) ||
      typeof m.path !== 'string' ||
      !/^\/[A-Za-z0-9/_-]{0,199}$/.test(m.path) ||
      !['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(m.method) ||
      !Array.isArray(m.responses) ||
      !m.responses.length ||
      m.responses.length > 8
    )
      throw fail('Mocks need a local path, method and 1–8 responses.');
    return {
      path: m.path,
      method: m.method,
      responses: m.responses.map(r => {
        if (
          !object(r) ||
          !Number.isInteger(r.status) ||
          r.status < 200 ||
          r.status > 599 ||
          JSON.stringify(r.json ?? {}).length > 8000
        )
          throw fail('Mock responses need a 200–599 status and bounded JSON.');
        return { status: r.status, json: r.json ?? {} };
      })
    };
  });
  if (new Set(normalizedMocks.map(m => m.method + ':' + m.path)).size !== normalizedMocks.length)
    throw fail('Mock method/path pairs must be distinct.');
  let second = false;
  const steps = b.steps.map(s => {
    if (customer && goal && b.webRoot && object(s) && customerControls.includes(s.action)) {
      if (s.testId !== '' || s.value !== '' || Object.keys(s).length !== 3)
        throw fail('Use empty fields when changing day or editor.');
      if (s.action !== 'nextDay') {
        if (second === (s.action === 'secondSession')) throw fail('Choose the other editor.');
        second = !second;
      }
      return { action: s.action, name: s.action };
    }
    if (!object(s) || !actions.includes(s.action)) throw fail('Unsupported browser test action.');
    const step = { action: s.action, name: text(s.name ?? s.action, 'Step name', 100, true) };
    if (s.action === 'reload') {
      if (!b.webRoot) throw fail('Reload checks require a local static web root.');
      return step;
    }
    if (s.action === 'screenshot') return step;
    const locators = ['selector', 'role', 'label', 'testId'].filter(k => s[k] !== undefined);
    if (locators.length !== 1) throw fail('Each browser step needs exactly one CSS selector, role, label or test ID.');
    const key = locators[0];
    step[key] = text(s[key], 'Browser locator', 500, true);
    if (key === 'selector' && /^(?:javascript|file|https?):/i.test(step[key]))
      throw fail('Use a DOM selector, not a URL.');
    if (key === 'role') step.accessibleName = text(s.accessibleName ?? '', 'Accessible name', 200);
    if (s.action === 'count') {
      if (!Number.isInteger(s.count) || s.count < 0 || s.count > 10000) throw fail('Invalid expected count.');
      step.count = s.count;
    }
    step.value = text(s.value ?? '', 'Expected text/value or key', 2000);
    if (
      s.action === 'press' &&
      !/^(?:(?:Shift|Control|Alt|Meta)\+)?(?:Tab|Enter|Space|Escape|Arrow(?:Up|Down|Left|Right)|Home|End|Backspace|Delete)$/.test(
        step.value
      )
    )
      throw fail('Use a supported browser navigation key.');
    return step;
  });
  if (steps.filter(s => s.action === 'screenshot').length > 3)
    throw fail('Use up to three named screenshots per viewport.');
  return {
    ...(b.url ? { url: b.url } : { webRoot: relativePath(b.webRoot) }),
    viewports: viewports.map(({ name, width, height }) => ({ name, width, height })),
    mocks: normalizedMocks,
    steps
  };
}
const safeUrl = value => {
  try {
    const u = new URL(value);
    return (u.origin + u.pathname).slice(0, 500);
  } catch {
    return 'Non-HTTP request';
  }
};
async function until(check, signal, ms = 5000) {
  const end = Date.now() + ms;
  do {
    if (signal.aborted) throw Error('Browser verification cancelled or timed out');
    if (await check()) return;
    await new Promise(r => setTimeout(r, 50));
  } while (Date.now() < end);
  throw Object.assign(Error('Browser assertion did not become true within ' + ms / 1000 + ' seconds'), {
    assertionTimeout: true
  });
}
function locator(page, step) {
  if (step.role)
    return page.getByRole(step.role, { ...(step.accessibleName ? { name: step.accessibleName, exact: true } : {}) });
  if (step.label) return page.getByLabel(step.label, { exact: true });
  if (step.testId) return page.getByTestId(step.testId);
  return page.locator(step.selector);
}
// Record only step numbers. Page text, form values and credentials stay in
// the disposable browser. Focus and typing back the supplied input are not outcomes.
async function outcomeVisible(page, step, exact = false) {
  const target = locator(page, step);
  if (step.action === 'count')
    return step.count > 0 && (await target.count()) === step.count && (await target.first().isVisible());
  if ((await target.count()) !== 1 || !(await target.isVisible())) return false;
  if (step.action === 'text') {
    const actual = await target.innerText();
    return (
      !!step.value &&
      (exact
        ? actual.trim().replace(/\s+/g, ' ') === step.value.trim().replace(/\s+/g, ' ')
        : actual.includes(step.value))
    );
  }
  if (step.action === 'enabled') return target.isEnabled();
  if (step.action === 'disabled') return target.isDisabled();
  return step.action === 'visible';
}
export async function runBrowserChecks(
  config,
  {
    root,
    webRoot,
    output,
    signal: parentSignal,
    onEvent,
    serve,
    launch,
    measureLayout = false,
    monitorOnly = false,
    healthProbe = false,
    requireVisibleText = false,
    exactOutcome = false,
    feedbackStart = 0,
    requireOutcome = false
  }
) {
  const { chromium } = await import('playwright-core');
  let host, browser;
  const signal = AbortSignal.any([parentSignal, AbortSignal.timeout(90000)]),
    checks = [],
    viewports = [],
    evidenceFiles = [];
  const save = async (name, value) => {
    if (monitorOnly) return;
    await writeFile(join(output, name), typeof value === 'string' ? value : JSON.stringify(value, null, 2));
    evidenceFiles.push(name);
  };
  const abort = () => browser?.close().catch(() => {});
  signal.addEventListener('abort', abort, { once: true });
  let failure = '';
  try {
    if (signal.aborted) throw Error('Browser verification cancelled before launch');
    if (webRoot) host = await serve(webRoot);
    const url = config.url ?? host.url,
      origin = new URL(url).origin;
    const calendar = config.steps.some(s => s.action === 'nextDay');
    const editors = config.steps.some(s => s.action === 'secondSession' || s.action === 'firstSession');
    if (
      (calendar || editors) &&
      !(monitorOnly && exactOutcome && host?.privateState && host.route && !config.mocks.length)
    )
      throw Error('Day and editor checks require a private, disposable customer example.');
    browser = await (launch ?? (options => chromium.launch(options)))({
      ...(process.platform === 'linux'
        ? { executablePath: '/usr/bin/chromium', chromiumSandbox: true }
        : { channel: 'chrome' }),
      headless: true,
      ...(host?.route
        ? { chromiumSandbox: true, args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--disable-background-networking'] }
        : {}),
      timeout: 15000
    });
    if (signal.aborted) throw Error('Browser verification cancelled during launch');
    for (const viewport of config.viewports) {
      if (signal.aborted) throw Error('Browser verification cancelled or timed out');
      const contexts = [],
        pages = [];
      const workspace = editors ? randomBytes(32).toString('hex') : undefined;
      // Dublin is UTC+1 throughout this fixed July fixture. Straddle
      // local midnight and vary the reporting hour across the two screens.
      const days = config.steps.filter(step => step.action === 'nextDay').length;
      const clock = day => Date.UTC(2026, 6, 12 + day, -1, calendarMinutes(days - day, viewport.name));
      let date = 0;
      let time = clock(date);
      const layout = [],
        conflicts = host?.privateState && !config.mocks.length ? privateConflicts(origin, workspace) : null,
        consoleMessages = [],
        requests = [],
        pageErrors = [],
        expectedPaths = new Set(),
        used = new Map();
      let outcomeStep = 0,
        originalOutcome = 0;
      let page,
        problem = '',
        shot = 0,
        diagnosticsTruncated = false;
      const record = (items, value) => {
        if (items.length >= 100) {
          diagnosticsTruncated = true;
          return;
        }
        items.push(value);
      };
      const capture = async () => {
        if (monitorOnly) return;
        const name = `browser-${viewport.name}-${++shot}.png`;
        await page.screenshot({ path: join(output, name), animations: 'disabled', timeout: 5000 });
        evidenceFiles.push(name);
      };
      const writes = new Set(),
        committed = new WeakSet(),
        rejected = new WeakMap();
      const openSession = async () => {
        const context = await browser.newContext({
          ...(host?.route ? { offline: true } : {}),
          ...(calendar ? { timezoneId: 'Europe/Dublin' } : {}),
          viewport: { width: viewport.width, height: viewport.height },
          serviceWorkers: 'block',
          acceptDownloads: false
        });
        contexts.push(context);
        if (calendar) await context.clock.setFixedTime(time);
        await context.routeWebSocket('**/*', ws => ws.close());
        await context.route('**/*', async route => {
          const request = route.request(),
            u = new URL(request.url());
          if (u.origin !== origin) {
            record(requests, {
              kind: 'blocked_external',
              method: request.method(),
              url: safeUrl(request.url()),
              expected: false
            });
            return route.abort('blockedbyclient');
          }
          const mock = config.mocks.find(m => m.path === u.pathname && m.method === request.method());
          if (!mock) return host?.route ? host.route(route, workspace, conflicts?.readPage) : route.continue();
          const index = used.get(mock) ?? 0,
            response = mock.responses[index];
          if (!response) {
            record(requests, {
              kind: 'mock_exhausted',
              method: mock.method,
              url: safeUrl(request.url()),
              expected: false
            });
            return route.abort();
          }
          used.set(mock, index + 1);
          if (response.status >= 400) expectedPaths.add(u.pathname);
          record(requests, {
            kind: 'mock_response',
            method: mock.method,
            url: safeUrl(request.url()),
            status: response.status,
            expected: true
          });
          return route.fulfill({
            status: response.status,
            contentType: 'application/json',
            body: JSON.stringify(response.json)
          });
        });
        context.on('console', message => {
          let path = '';
          try {
            path = new URL(message.location().url).pathname;
          } catch {}
          record(consoleMessages, {
            type: message.type(),
            text: message.text().slice(0, 2000),
            url: safeUrl(message.location().url),
            expected:
              message.type() === 'error' &&
              message.text().startsWith('Failed to load resource:') &&
              expectedPaths.has(path)
          });
        });
        // Reload can cancel a save that the preceding click has just begun.
        // Track the transport, without trusting the app's own success text.
        // Network failures are still recorded and fail the whole viewport.
        if (conflicts || config.steps.some(step => step.action === 'reload')) {
          context.on('request', request => {
            conflicts?.request(request);
            if (
              ['PUT', 'POST', 'PATCH', 'DELETE'].includes(request.method()) &&
              new URL(request.url()).origin === origin
            )
              writes.add(request);
          });
          context.on('requestfinished', request => {
            writes.delete(request);
            conflicts?.finished(request);
          });
          context.on('requestfailed', request => writes.delete(request));
        }
        context.on('weberror', error => record(pageErrors, error.error().message.slice(0, 2000)));
        context.on('requestfailed', request => {
          conflicts?.failed(request);
          const failure = request.failure()?.errorText?.slice(0, 200);
          // On reload Chromium may discard an unread response body after
          // a witnessed commit or a rejection with proven recovery.
          const discarded =
            failure === 'net::ERR_ABORTED' && (rejected.get(request)?.expected === true || committed.has(request));
          record(requests, {
            kind: discarded
              ? committed.has(request)
                ? 'discarded_commit_body'
                : 'discarded_conflict_body'
              : 'request_failed',
            method: request.method(),
            url: safeUrl(request.url()),
            failure,
            expected: discarded
          });
        });
        context.on('response', response => {
          if (response.status() < 400) {
            // A private data PUT returns 200 only after committing. The
            // editor can ignore its body, which delays requestfinished.
            if (
              editors &&
              response.status() === 200 &&
              conflicts?.isWriteTarget(response.url()) &&
              response.request().method() === 'PUT'
            ) {
              writes.delete(response.request());
              committed.add(response.request());
            }
            return conflicts?.response(response, null);
          }
          let path = '';
          try {
            path = new URL(response.url()).pathname;
          } catch {}
          const diagnostic = {
            kind: 'http_error',
            url: safeUrl(response.url()),
            status: response.status(),
            expected: expectedPaths.has(path)
          };
          record(requests, diagnostic);
          // A rejected write has not changed data. Browsers can defer
          // requestfinished indefinitely when the UI ignores its error body.
          // The separate conflict check must prove recovery before we proceed.
          if (conflicts?.response(response, diagnostic)) {
            rejected.set(response.request(), diagnostic);
            writes.delete(response.request());
          }
          // A failed editor write is already terminal. It remains an
          // unexpected error unless conflict handling was proven above.
          if (editors) writes.delete(response.request());
        });
        let ownPage;
        context.on('page', newPage => {
          if (ownPage && newPage !== ownPage) {
            problem = 'Unexpected popup opened';
            newPage.close().catch(() => {});
          }
        });
        if (!monitorOnly) await context.tracing.start({ screenshots: true, snapshots: true, sources: false });
        ownPage = await context.newPage();
        ownPage.setDefaultTimeout(healthProbe ? 12000 : 5000);
        ownPage.on('dialog', dialog => dialog.dismiss());
        await ownPage.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 });
        pages.push(ownPage);
        return ownPage;
      };
      try {
        page = await openSession();
        const candidates = new Set();
        let visibleBeforeReload = -1;
        const isAction = s => ['click', 'fill', 'press', 'select', 'check', 'uncheck'].includes(s.action);
        const firstAction = config.steps.findIndex(isAction);
        const followup = feedbackStart ? config.steps.findIndex((s, i) => i >= feedbackStart && isAction(s)) : -1;
        for (const [index, step] of config.steps.entries()) {
          if (feedbackStart && index === feedbackStart) {
            if (!outcomeStep || firstAction >= feedbackStart || followup === -1)
              throw Error('Each browser journey must show its own result after an interaction.');
            originalOutcome = outcomeStep;
            outcomeStep = 0;
            candidates.clear();
          }
          if (requireOutcome && (index === firstAction || index === followup)) {
            for (const [i, s] of config.steps.entries()) {
              if (
                i > index &&
                ['text', 'visible', 'enabled', 'disabled', 'count'].includes(s.action) &&
                !(await outcomeVisible(page, s, exactOutcome))
              )
                candidates.add(i);
            }
          }
          if (signal.aborted) throw Error('Browser verification cancelled or timed out');
          onEvent({ type: 'browser_step', text: `${viewport.name}: ${step.name}` });
          try {
            if (step.action === 'reload' || customerControls.includes(step.action)) {
              // Give the browser a round trip to report requests initiated by
              // the action. Never wait for unrelated polling or all network IO.
              await page.evaluate(() => true);
              try {
                await until(() => writes.size === 0, signal);
              } catch (error) {
                if (signal.aborted) throw error;
                throw Error('A save was still in progress before reload.');
              }
              if (step.action === 'secondSession') page = pages[1] ?? (await openSession());
              else if (step.action === 'firstSession') page = pages[0];
              else {
                if (step.action === 'nextDay') {
                  time = clock(++date);
                  for (const context of contexts) await context.clock.setFixedTime(time);
                } else if (
                  healthProbe &&
                  exactOutcome &&
                  candidates.has(index + 1) &&
                  config.steps[index + 1]?.action === 'text' &&
                  (await outcomeVisible(page, config.steps[index + 1], true))
                ) {
                  // Remember only whether this exact, newly produced result was
                  // present before the explicit persistence check.
                  visibleBeforeReload = index + 1;
                }
                await page.reload({ waitUntil: 'domcontentloaded', timeout: 15000 });
              }
            } else if (step.action === 'screenshot') await capture();
            else {
              const target = locator(page, step);
              const submit = conflicts && (step.action === 'click' || step.action === 'press');
              if (submit) await conflicts.before(page);
              if (step.action === 'click') await target.click();
              else if (step.action === 'fill') {
                await target.fill(step.value);
                conflicts?.fill(page, step.testId, step.value);
              } else if (step.action === 'select') {
                await target.selectOption(step.value);
                conflicts?.fill(page, step.testId, step.value, step.action);
              } else if (step.action === 'press') await target.press(step.value);
              else if (step.action === 'check' || step.action === 'uncheck') {
                await target.setChecked(step.action === 'check');
                conflicts?.fill(page, step.testId, String(step.action === 'check'), step.action);
              } else if (['visible', 'hidden'].includes(step.action)) await target.waitFor({ state: step.action });
              else
                await until(
                  async () => {
                    if (step.action === 'count') return (await target.count()) === step.count;
                    if ((await target.count()) !== 1) return false;
                    if (step.action === 'text')
                      return exactOutcome || requireVisibleText
                        ? outcomeVisible(page, step, exactOutcome)
                        : (await target.textContent())?.includes(step.value);
                    if (step.action === 'value') return (await target.inputValue()) === step.value;
                    if (step.action === 'focused')
                      return target.evaluate(element => element === element.ownerDocument.activeElement);
                    if (step.action === 'enabled') return target.isEnabled();
                    if (step.action === 'disabled') return target.isDisabled();
                    return false;
                  },
                  signal,
                  healthProbe ? 12000 : 5000
                );
              if (submit) {
                await page.evaluate(() => true);
                await conflicts.after(page, check => until(check, signal));
              }
            }
            if (
              measureLayout &&
              ['visible', 'text', 'value', 'focused', 'enabled', 'disabled', 'count'].includes(step.action)
            ) {
              const sample = await page.evaluate(layoutSample);
              recordLayout(layout, sample, index + 1);
              if (
                viewport.name === 'mobile' &&
                viewport.width === 390 &&
                layout.at(-1)?.search?.length &&
                !layout.some(s => s.narrow)
              ) {
                try {
                  await page.setViewportSize({ width: 320, height: viewport.height });
                  recordLayout(layout, await page.evaluate(layoutSample), index + 1, true);
                } finally {
                  await page.setViewportSize({ width: viewport.width, height: viewport.height });
                }
              }
            }
            if (!outcomeStep && candidates.has(index) && (await outcomeVisible(page, step, exactOutcome)))
              outcomeStep = index + 1;
            checks.push({ viewport: viewport.name, name: step.name, passed: true });
          } catch (error) {
            // A slow locator or an output that never populated is inconclusive.
            // A known result disappearing on reload is different: require the
            // page to have finished opening with its controls usable again.
            let missed = monitorOnly && !signal.aborted && (error.name === 'TimeoutError' || error.assertionTimeout);
            if (healthProbe && missed) {
              missed = false;
              if (step.action === 'text' && error.assertionTimeout) {
                const target = locator(page, step);
                if ((await target.count()) === 1) {
                  const actual = (await target.innerText()).trim();
                  if (actual) {
                    missed =
                      (await target.isVisible()) &&
                      !/^(?:loading|saving|working|please wait|starting|opening|updating)\b/i.test(actual) &&
                      !(await outcomeVisible(page, step, exactOutcome));
                  } else if (visibleBeforeReload === index && firstAction >= 0) {
                    const control = locator(page, config.steps[firstAction]);
                    missed =
                      (await control.count()) === 1 &&
                      (await control.isVisible()) &&
                      (await control.isEnabled()) &&
                      (await target.evaluate(
                        element =>
                          element.ownerDocument.readyState === 'complete' &&
                          !element.ownerDocument.querySelector('[aria-busy="true"]') &&
                          !element.textContent.trim() &&
                          element.checkVisibility({ opacityProperty: true, visibilityProperty: true })
                      ));
                  }
                }
              }
            }
            checks.push({
              viewport: viewport.name,
              name: step.name,
              passed: false,
              ...(error.conflictIssue ? { conflictIssue: error.conflictIssue } : {}),
              ...(missed ? { missedStep: index + 1 } : {})
            });
            throw Error(`${viewport.name} · ${step.name}: ${error.message}`);
          }
        }
        if ((requireOutcome && !outcomeStep) || conflicts?.missingOverlap) {
          if (monitorOnly && exactOutcome && !signal.aborted && checks.at(-1)?.viewport === viewport.name)
            Object.assign(checks.at(-1), { passed: false, missedStep: config.steps.length });
          if (conflicts?.missingOverlap)
            throw Error('Two separate editors must demonstrate a protected save conflict.');
          throw Error(
            'Show a visible result that changes after an interaction. Existing text, focus or echoed input alone does not demonstrate a working feature.'
          );
        }
        if (config.mocks.some(m => (used.get(m) ?? 0) !== m.responses.length))
          throw Error('A configured mock response was not exercised');
        conflicts?.finish(consoleMessages);
        if (
          diagnosticsTruncated ||
          pageErrors.length ||
          consoleMessages.some(m => m.type === 'error' && !m.expected) ||
          requests.some(r => !r.expected) ||
          problem
        )
          throw Error(
            problem ||
              (diagnosticsTruncated
                ? 'Browser diagnostics exceeded the bounded capture limit'
                : 'Unexpected page, console or network errors; inspect browser diagnostics')
          );
      } catch (error) {
        problem = String(error.message).slice(0, 2000);
        failure ||= problem;
      } finally {
        try {
          if (page) await capture();
        } catch {}
        const trace = `browser-${viewport.name}-trace.zip`;
        try {
          if (!monitorOnly) {
            await contexts[0].tracing.stop({ path: join(output, trace) });
            evidenceFiles.push(trace);
          }
        } catch {}
        await save(`browser-${viewport.name}-console.json`, { pageErrors, console: consoleMessages });
        await save(`browser-${viewport.name}-network.json`, requests);
        viewports.push({
          name: viewport.name,
          width: viewport.width,
          height: viewport.height,
          passed: !problem,
          ...(measureLayout ? { layout } : {}),
          ...(requireOutcome ? { outcomeStep } : {}),
          ...(feedbackStart ? { originalOutcome } : {}),
          error: problem,
          diagnosticsTruncated,
          consoleErrors: consoleMessages.filter(m => m.type === 'error' && !m.expected).length,
          pageErrors: pageErrors.length,
          unexpectedRequests: requests.filter(r => !r.expected).length,
          ...(conflicts ? { handledConflicts: requests.filter(r => r.kind === 'handled_conflict').length } : {}),
          mockedResponses: requests.filter(r => r.kind === 'mock_response').length
        });
        for (const context of contexts) await context.close().catch(() => {});
      }
    }
  } catch (error) {
    failure ||= String(error.message).slice(0, 2000);
  } finally {
    signal.removeEventListener('abort', abort);
    await browser?.close().catch(() => {});
    await host?.close();
  }
  if (monitorOnly) signal.throwIfAborted();
  const result = {
    passed: !failure && !signal.aborted,
    checks,
    viewports,
    ...(!browser && !signal.aborted && failure ? { startupFailed: true } : {}),
    error: failure || (signal.aborted ? 'Browser verification cancelled or timed out' : ''),
    errors: viewports.filter(v => !v.passed).map(v => v.error),
    browser: 'Chrome · isolated non-persistent contexts',
    isolation:
      'Same-origin loopback HTTP only; external requests and all WebSockets blocked; service workers disabled; no existing browser login reused.',
    limitations:
      'Configured interaction checks and viewport sizes only; simulated responses do not verify a production signup service.'
  };
  await save('browser-report.json', result);
  return { ...result, evidenceFiles };
}
