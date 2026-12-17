import { confined, staticServer } from './verification.mjs';

// Probe static content only. A JavaScript shell needs its configured browser
// journey and is not evidence that the underlying controls were exercised.
/* global document, window, getComputedStyle */
export async function inspectWeb(plan, { root, project, signal }) {
  const path = project.testProfile.browser?.webRoot;
  if (!path) return;
  const { chromium } = await import('playwright-core');
  const host = await staticServer(path === '.' ? root : await confined(root, path));
  let browser;
  const abort = () => browser?.close().catch(() => {});
  signal.addEventListener('abort', abort, { once: true });
  try {
    browser = await chromium.launch({ channel: 'chrome', headless: true, timeout: 15000 });
    signal.throwIfAborted();
    const context = await browser.newContext({
      javaScriptEnabled: false,
      serviceWorkers: 'block',
      acceptDownloads: false
    });
    await context.route('**/*', route =>
      new URL(route.request().url()).origin === host.url ? route.continue() : route.abort()
    );
    const page = await context.newPage();
    const views = [];
    for (const width of [360, 960]) {
      await page.setViewportSize({ width, height: 720 });
      await page.emulateMedia({ colorScheme: width === 360 ? 'light' : 'dark' });
      const response = await page.goto(host.url, { timeout: 5000 });
      if (!response?.ok() || !(await page.evaluate(() => document.body.innerText.trim().length))) return;
      await page.keyboard.press('Tab');
      views.push(
        await page.evaluate(() => {
          const el = document.activeElement;
          const style = getComputedStyle(el);
          return {
            overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
            interactive: Boolean(
              document.querySelector('a[href],input:enabled,button:enabled,select:enabled,textarea:enabled')
            ),
            focus: el !== document.body && el.getBoundingClientRect().height > 0,
            indicator: parseFloat(style.outlineWidth) > 0 || style.boxShadow !== 'none'
          };
        })
      );
    }
    const record = (id, passed, detail) =>
      Object.assign(
        plan.cases.find(c => c.id === id),
        {
          status: passed ? 'passed' : 'failed',
          source: 'Static page',
          level: 1,
          detail
        }
      );
    const overflow = views.some(v => v.overflow);
    record(
      'layout',
      !overflow,
      overflow
        ? 'The static page overflows its viewport.'
        : 'No horizontal overflow at 360 or 960 pixels with scripts off.'
    );
    if (views.every(v => v.interactive && v.focus && v.indicator))
      record(
        'keyboard',
        true,
        'First Tab reached a visible control with an outline or shadow at both widths. Full keyboard flow unverified.'
      );
  } finally {
    signal.removeEventListener('abort', abort);
    await browser?.close().catch(() => {});
    await host.close();
  }
}
