import { fail } from './store.mjs';
import { screenshotPNG } from './ticket-images.mjs';

const actions = ['click', 'double-click', 'menu', 'control-menu', 'shortcut'];
export function desktopPlan(value) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.length || value.length > 12) throw fail('Choose 1–12 desktop steps.');
  return value.map(step => {
    if (
      !step ||
      !actions.includes(step.action) ||
      !['target', 'expect'].every(k => typeof step[k] === 'string' && /^[a-zA-Z0-9._-]{1,64}$/.test(step[k]))
    )
      throw fail('Each desktop step needs an action, target and expected observation.');
    return { action: step.action, target: step.target, expect: step.expect };
  });
}

// The isolated app must report the ordered events and post-action observations
// it actually saw, with a retained PNG for each step. A smoke pass alone is
// insufficient. No coordinates, arbitrary text, or host-wide input is accepted.
export async function desktopCheck(plan, report, read, save) {
  const check = {
    name: 'Offline desktop interactions',
    kind: 'desktop-interactions',
    passed: false,
    steps: [],
    error: ''
  };
  try {
    const trace = report?.desktop;
    if (
      !report?.build ||
      trace?.format !== 'peyton-desktop-v1' ||
      trace.build !== report.build ||
      trace.offline !== true ||
      !Array.isArray(trace.steps) ||
      trace.steps.length !== plan.length
    )
      throw Error('Missing matching offline interaction trace.');
    for (const [index, expected] of plan.entries()) {
      const actual = trace.steps[index],
        file = 'desktop-' + (index + 1) + '.png';
      if (
        actual?.action !== expected.action ||
        actual.target !== expected.target ||
        actual.observed !== expected.expect ||
        actual.dispatched !== true ||
        actual.file !== file
      )
        throw Error('Desktop observation mismatch at step ' + (index + 1) + '.');
      const image = screenshotPNG(await read(file));
      if (!(await save(file, image.bytes))) throw Error('Desktop frame could not be retained.');
      check.steps.push({ ...expected, file });
    }
    check.passed = true;
  } catch (error) {
    check.error = String(error.message).slice(0, 200);
  }
  return check;
}
