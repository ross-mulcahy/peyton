import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryWorkspace } from './temporary-workspace.mjs';
import { runVerification } from '../lib/verification.mjs';
import { checkedModuleExamples, completeModuleExamples, provedModuleExamples } from '../lib/module-examples.mjs';

// The adopted calculator has only a whole-day test. These are customer
// examples held outside the candidate, including the half-unit boundary.
function usage(task, watts, hoursPerDay, days, centsPerKwh, kWh, euros) {
  return {
    task,
    module: 'usage.mjs',
    exportName: 'estimate',
    args: JSON.stringify([{ watts, hoursPerDay, days, centsPerKwh }]),
    expected: kWh === undefined ? '' : JSON.stringify({ kWh, euros }),
    throws: kWh === undefined ? 'RangeError' : ''
  };
}
const examples = [
  usage('Leave a device running all month.', 100, 24, 30, 25, 72, 18),
  usage('Use a partial hour.', 80, 8.5, 30, 25, 20.4, 5.1),
  usage('Use a quarter hour.', 125, 1.25, 8, 32, 1.25, 0.4),
  usage('Apply a fractional tariff.', 100, 10, 10, 28.75, 10, 2.88),
  usage('Price the unrounded amount of energy.', 19.6, 1, 1, 25, 0.02, 0),
  usage('Round a half cent up.', 20, 1, 1, 25, 0.02, 0.01),
  usage('Round a half watt-hour up.', 24.7, 10.5, 10, 25, 2.594, 0.65),
  usage('Switch the device off.', 500, 0, 31, 31, 0, 0),
  usage('Run at no charge.', 1000, 1.5, 2, 0, 3, 0),
  usage('Reject negative power.', -1, 4, 3, 27),
  usage('Reject a longer day.', 100, 24.01, 3, 27),
  usage('Reject a fraction of a day.', 100, 4, 1.5, 27),
  usage('Reject text instead of a number.', 100, 4, '5', 27),
  usage('Reject missing hours.', 100, undefined, 3, 27)
];
const candidate = calculation => `
export function estimate({ watts, hoursPerDay, days, centsPerKwh }) {
  if (![watts, hoursPerDay, days, centsPerKwh].every(v => Number.isFinite(v) && v >= 0)
     || hoursPerDay > 24 || !Number.isInteger(days)) throw new RangeError();
  const raw = watts * hoursPerDay * days / 1000;
  ${calculation}
}`;
const incomplete = candidate(`
  const kWh = Math.round(raw * 1000) / 1000;
  return { kWh, euros: Math.round(kWh * centsPerKwh) / 100 };`);
const reordered = candidate(`
  const kWh = Number((watts * hoursPerDay * days / 1000).toFixed(3));
  return { kWh, euros: Math.round(raw * centsPerKwh) / 100 };`);
const correct = candidate(`
  // Multiply decimal factors exactly, then round the final ratio half up.
  function rounded(factors) {
    let n = 1n, d = 1n;
    for (const factor of factors) {
      const [digits, exp = 0] = String(factor).split('e');
      const [whole, fraction=''] = digits.split('.');
      const places = fraction.length - Number(exp);
      n *= BigInt(whole + fraction) * 10n ** BigInt(Math.max(-places, 0));
      d *= 10n ** BigInt(Math.max(places, 0));
    }
    return Number((2n * n + d) / (2n * d));
  }
  return { kWh: rounded([watts, hoursPerDay, days]) / 1000,
    euros: rounded([watts, hoursPerDay, days, centsPerKwh, 0.001]) / 100 };`);

async function verify(t, source, moduleExamples = examples) {
  const { dir } = await temporaryWorkspace(t, 'peyton-adopted-check-');
  const root = join(dir, 'copy');
  await mkdir(root);
  await writeFile(join(root, 'usage.mjs'), source);
  await writeFile(
    join(root, 'usage.test.mjs'),
    `
    import test from 'node:test';
    import assert from 'node:assert/strict';
    import { estimate } from './usage.mjs';
    test('whole days', () => assert.deepEqual(estimate({ watts: 100, hoursPerDay: 24, days: 30, centsPerKwh: 25 }), { kWh: 72, euros: 18 }));
  `
  );
  const result = await runVerification({
    project: {
      path: root,
      adoption: true,
      testProfile: {
        version: 1,
        commands: [{ name: 'Owner tests', kind: 'test', argv: [process.execPath, '--test', 'usage.test.mjs'] }]
      }
    },
    outputDirectory: join(dir, 'receipts'),
    moduleExamples,
    signal: new AbortController().signal,
    onEvent: () => {}
  });
  assert.equal(result.report.checks[0].passed, true, JSON.stringify(result.report.checks[0]));
  return result.report;
}

test('Power Ledger cannot report delivery when a partial fix prices rounded energy', async t => {
  const report = await verify(t, incomplete);
  assert.equal(report.passed, false);
  assert.equal(report.checks.at(-1).name, examples[4].task);
});

test('ordinary examples for a part-time electricity request gain independent half-unit and unrounded bill checks', async t => {
  const brief =
    'My electricity estimates look wrong when a server runs for part of an hour. Fix part-time use and small amounts. Follow the billing rules.';
  const weak = [examples[0], { ...examples[1], task: 'A halfway example in name only' }];
  assert.throws(() => checkedModuleExamples(weak, false, brief), /halfway/);
  const reorderedKeys = { ...weak[1], args: '[{"hoursPerDay":8.5,"days":30,"watts":80,"centsPerKwh":25}]' };
  assert.throws(() => checkedModuleExamples([weak[0], reorderedKeys], false, brief), /halfway/);
  const strong = completeModuleExamples(weak, brief);
  assert.equal(weak.length, 2);
  assert.equal(strong.length, 7);
  assert.equal(JSON.parse(strong[2].expected).kWh, 2.594);
  assert.deepEqual(completeModuleExamples(strong, brief), strong);
  for (const source of [incomplete, reordered, correct]) {
    const report = await verify(t, source, strong);
    assert.equal(report.passed, source === correct);
  }
});

test('Power Ledger blocks a reordered floating-point result of 2.593 instead of 2.594', async t => {
  assert.equal(((24.7 * 10.5 * 10) / 1000).toFixed(3), '2.593');
  const report = await verify(t, reordered);
  assert.equal(report.passed, false);
  assert.equal(report.checks.at(-1).name, examples[6].task);
});

test('Power Ledger passes the independent fractional, boundary and invalid-input examples', async t => {
  const report = await verify(t, correct);
  assert.equal(report.passed, true, JSON.stringify(report.checks.at(-1)));
  assert.equal(report.checks.length, 1 + examples.length);
  assert.ok(report.tree);
  assert.ok(provedModuleExamples(examples, report.checks));
  assert.equal(provedModuleExamples(examples, report.checks.slice(0, -1)), false);
  assert.equal(provedModuleExamples(examples, report.checks.toReversed()), false);
  const tampered = structuredClone(examples);
  tampered[0].expected = '{}';
  assert.equal(provedModuleExamples(tampered, report.checks), false);
});

test('module checks require specific local functions, distinct inputs and one precise result', () => {
  for (const extra of [
    { module: '../outside.mjs' },
    { module: '/absolute.js' },
    { module: 'https:script.js' },
    { module: 'node_modules/pkg/run.mjs' },
    { module: 'name.js?source.js' },
    { exportName: 'run()' },
    { args: '[]; throw Error()' },
    { args: 'null' },
    { args: '[1e309]' },
    { expected: '' },
    { expected: 'NaN' },
    { throws: 'TypeError' },
    { expected: '', throws: 'Any' },
    { script: 'return true' },
    { args: examples[0].args }
  ])
    assert.throws(() => checkedModuleExamples([examples[0], { ...examples[1], ...extra }]));
  const many = Array.from({ length: 36 }, (_, index) => ({ ...examples[0], args: JSON.stringify([index]) }));
  assert.throws(() => checkedModuleExamples(many));
  assert.equal(checkedModuleExamples(many, true).length, 36);
  assert.throws(() => checkedModuleExamples([], true));
});

test('a process that exits without returning cannot satisfy the approved result', async t => {
  const report = await verify(
    t,
    correct.replace('  const raw =', '  if(hoursPerDay < 24) process.exit(0);\n  const raw =')
  );
  assert.equal(report.passed, false);
  assert.equal(report.checks.at(-1).name, examples[1].task);
});

test('a missing export cannot satisfy an expected error', async t => {
  const report = await verify(t, correct, [
    { ...examples.at(-2), exportName: 'absent', throws: 'TypeError' },
    examples[1]
  ]);
  assert.equal(report.passed, false);
  assert.equal(report.checks.at(-1).name, examples.at(-2).task);
});

test('approved module checks cannot write into the candidate', async t => {
  const triesToWrite =
    "import { writeFileSync } from 'node:fs';\n" +
    correct.replace('  const raw =', "  if(hoursPerDay < 24) writeFileSync('new-file','unexpected');\n  const raw =");
  const report = await verify(t, triesToWrite);
  assert.equal(report.passed, false);
  assert.equal(report.checks.at(-1).name, examples[1].task);
});

test('incomplete proposed examples cannot prove a rounding request', () => {
  const brief = 'Check fractional usage, rounding results to the nearest unit.';
  for (const cases of [
    [examples[0], examples[5]],
    [examples[0], examples[1]],
    [examples[0], examples[10]],
    [examples[0], { ...examples[1], args: '["1.125"]' }],
    [examples[0], { ...examples[6], expected: examples[0].expected }],
    [examples[1], { ...examples[1], args: '[{"centsPerKwh":25,"days":30,"hoursPerDay":8.5,"watts":80}]' }]
  ])
    assert.throws(() => checkedModuleExamples(cases, false, brief));
  assert.equal(checkedModuleExamples(examples, false, brief), examples);
  assert.throws(() => checkedModuleExamples(examples.slice(-2)));
});

test('billing examples distinguish explicit directions from prohibitions and stop for an unresolved rule', () => {
  const bills = (rule, readme = '') =>
    completeModuleExamples(examples.slice(0, 2), 'Check electricity estimates. ' + rule, readme)
      .slice(2)
      .map(item => JSON.parse(item.expected).euros);
  const nearest = [0.65, 0, 0.15, 0.1, 2.88];
  const down = [0.64, 0, 0.14, 0.1, 2.87];
  const up = [0.65, 0.01, 0.15, 0.1, 2.88];
  assert.deepEqual(bills('Work out my electricity bill. Always round up.', 'Round the bill down.'), up);
  assert.deepEqual(bills('Estimate my electricity bill. Round down, please.', 'Round the bill up.'), down);
  assert.deepEqual(
    bills('Work out my electricity bill. Show two decimals. Always round up.', 'Round the bill down.'),
    up
  );
  assert.deepEqual(bills('Estimate my bill. Use 2 decimal places. Please round it down.', 'Round the bill up.'), down);
  assert.deepEqual(bills('Show my electricity bill. No rounded corners please.', 'Round the bill down.'), down);
  assert.deepEqual(bills("Show my bill. Don't round the buttons.", 'Round the bill up.'), up);
  assert.deepEqual(bills('Show my bill. Display energy to two decimals. Round down.', 'Round the bill up.'), up);
  assert.deepEqual(bills('Estimate the final bill. Never round up. Round down instead.'), down);
  assert.deepEqual(bills('', 'Cost in euros. Round it up.'), up);
  assert.deepEqual(bills('Estimate the bill. For kWh, always round up.', 'Round the bill down.'), down);
  assert.deepEqual(bills('Estimate the bill. Show hours. Round up.', 'Round the bill down.'), down);
  assert.deepEqual(bills('Estimate the bill. Show a breakdown for each floor.', 'Round the bill up.'), up);
  assert.deepEqual(bills('Do not round the bill down; round to the nearest cent.', 'Round the bill down.'), nearest);
  assert.deepEqual(bills('Round to the nearest cent, not down.'), nearest);
  assert.deepEqual(bills('Don’t round the bill up, round it down.'), down);
  assert.deepEqual(bills('', 'Never round the bill down. Round the bill up.'), up);
  assert.deepEqual(bills('Round the bill to the nearest cent, with ties rounded down.'), [0.65, 0, 0.14, 0.1, 2.87]);
  assert.deepEqual(bills('Round the bill half to even.'), [0.65, 0, 0.14, 0.1, 2.88]);
  for (const rule of [
    'Calculate the final cost. Show two decimal places. Do not round it down.',
    'Calculate the final cost. Never round up.',
    'Estimate my electricity bill. Round down. Always round up.',
    'Never round the bill up.',
    "Don't round the bill down.",
    'The final charge must not be rounded up.',
    'You cannot round the bill up.',
    'Avoid rounding down the cost.',
    'Do not truncate the bill.',
    'Never round the final bill.',
    'Do not use half-up billing. Round to the nearest cent.',
    'Never round a half cent up.',
    'Do not round to the nearest cent.',
    'Never round the bill up. Round the bill up.',
    'Round the bill up, but round the bill down.'
  ]) {
    assert.throws(() => bills(rule, 'Round the bill up.'), { status: 409, message: /rounding/i });
    assert.throws(() => bills('', rule), { status: 409, message: /rounding/i });
  }
});

test('renamed electricity inputs retain independent time, cost and energy checks with the customer billing rule', async t => {
  const renamed = examples.slice(0, 2).map(item => {
    const [{ watts, hoursPerDay, days, centsPerKwh }] = JSON.parse(item.args);
    const { kWh, euros } = JSON.parse(item.expected);
    return {
      ...item,
      exportName: 'bill',
      args: JSON.stringify([{ rate: centsPerKwh, days, hours: hoursPerDay, power: watts }]),
      expected: JSON.stringify({ cost: euros, energy: kWh })
    };
  });
  const goal = 'Fix electricity estimates for part-time use and small amounts.';
  const suite = completeModuleExamples(renamed, goal);
  const added = suite.slice(2).map(item => [JSON.parse(item.args)[0], JSON.parse(item.expected)]);
  assert.deepEqual(added.find(([a]) => a.hours === 0.25)[1], { energy: 0.25, cost: 0.1 });
  assert.equal(added.find(([a]) => a.power === 290)[1].cost, 0.15);
  assert.equal(added.find(([a]) => a.power === 19.6)[1].cost, 0);
  assert.deepEqual(completeModuleExamples(suite, goal), suite);
  const halfHour = correct.replace('  const raw =', '  hoursPerDay = Math.round(hoursPerDay*2)/2; const raw =');
  for (const [code, pass] of [
    [halfHour, false],
    [incomplete, false],
    [correct, true]
  ]) {
    const implementation =
      code +
      'export function bill({power,hours,days,rate}){const {kWh,euros}=estimate({watts:power,hoursPerDay:hours,days,centsPerKwh:rate});return {energy:kWh,cost:euros}}';
    const result = await verify(t, implementation, suite);
    assert.equal(result.passed, pass, JSON.stringify(result.checks.at(-1)));
  }
  const rule = 'Every bill is rounded down to a whole cent.';
  for (const cases of [
    completeModuleExamples(renamed, goal + ' ' + rule),
    completeModuleExamples(renamed, goal, rule)
  ]) {
    const outputs = cases.slice(2).map(item => JSON.parse(item.expected));
    assert.deepEqual(outputs[0], { energy: 2.594, cost: 0.64 });
    assert.equal(outputs[2].cost, 0.14);
    assert.equal(outputs[4].cost, 2.87);
  }
});
