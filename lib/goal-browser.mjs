import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { browserProfile, goalStepLimit } from './browser-verification.mjs';

// Only declarative steps come from the product. Peyton supplies the static
// origin, browser, viewport sizes and data isolation, even for feedback builds.
export async function goalBrowserProfile(root, files) {
  const path = 'peyton.browser.json';
  if (!files['web/index.html']?.size || !files[path]?.size || files[path].size > 64 * 1024)
    throw Error(
      'Provide web/index.html and a peyton.browser.json file with up to ' +
        goalStepLimit +
        ' browser steps (64 KiB maximum).'
    );
  return parseJourney(await readFile(join(root, path), 'utf8'));
}

export function parseJourney(source) {
  const spec = JSON.parse(source);
  if (!spec || Object.keys(spec).join() !== 'steps')
    throw Error(
      'Use only the steps array in peyton.browser.json. Peyton supplies a static web root and two viewports.'
    );
  const config = browserProfile(
    {
      webRoot: 'web',
      viewports: [
        { name: 'desktop', width: 1280, height: 800 },
        { name: 'mobile', width: 390, height: 844 }
      ],
      steps: spec.steps
    },
    p => p,
    true
  );
  const interaction = config.steps.findIndex(s =>
    ['click', 'fill', 'press', 'select', 'check', 'uncheck'].includes(s.action)
  );
  const assertions = config.steps
    .slice(interaction + 1)
    .filter(s => ['visible', 'text', 'value', 'focused', 'enabled', 'disabled', 'count'].includes(s.action));
  if (
    !assertions.some(s => (s.action !== 'count' || s.count > 0) && (!['text', 'value'].includes(s.action) || s.value))
  )
    throw Error('Assert a visible product outcome in peyton.browser.json after interacting with the page.');
  return config;
}

// Compare the effective actions, including repeated assertions. A set of
// locators or a final count would miss a dropped check after a reload.
export async function journeyRegression(parent, original, stage, current) {
  const prior = await goalBrowserProfile(parent, original);
  let next;
  try {
    next = await goalBrowserProfile(stage, current);
  } catch {
    return (
      'Restore the original valid peyton.browser.json journey. Keep within ' + goalStepLimit + ' steps and 64 KiB.'
    );
  }
  let matched = 0;
  for (const step of next.steps) {
    if (isDeepStrictEqual(step, prior.steps[matched])) matched++;
    if (matched === prior.steps.length) return '';
  }
  return (
    'Restore every prior peyton.browser.json step in order, including original step ' +
    (matched + 1) +
    ' of ' +
    prior.steps.length +
    '. Insert new checks only within ' +
    goalStepLimit +
    ' steps and 64 KiB. Cover extra flows with mounted offline tests.'
  );
}
