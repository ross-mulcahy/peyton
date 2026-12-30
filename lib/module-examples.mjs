import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isSensitivePath } from './sensitive-paths.mjs';
import { outcomeId, needsFractions, roundingRequired, halfway } from './customer-outcome.mjs';
import { fail } from './store.mjs';

const invalid = () =>
  fail('Use distinct examples of a local JavaScript function with JSON arguments and an exact result or error.', 409);
const fields = ['module', 'exportName', 'task', 'args', 'expected', 'throws'];
function parsed(text) {
  try {
    return JSON.parse(text, (_key, value) => {
      if (typeof value === 'number' && !Number.isFinite(value)) throw invalid();
      return value;
    });
  } catch {
    throw invalid();
  }
}

// Object property order is not another example. Preserve array ordering.
const key = value =>
  JSON.stringify(value, (k, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map(field => [field, v[field]])
        )
      : v
  );
function hasFraction(value) {
  return typeof value === 'number'
    ? !Number.isInteger(value)
    : value !== null && typeof value === 'object' && Object.values(value).some(hasFraction);
}

const numeric = data =>
  typeof data === 'number' ? [data] : data && typeof data === 'object' ? Object.values(data).flatMap(numeric) : [];

// For this public unit contract the host can supply independent cases
// even when the planner only proposed ordinary whole-day examples.
function energyInterface(entry) {
  if (entry.throws) return false;
  const args = parsed(entry.args);
  const fields = value => value && typeof value === 'object' && Object.keys(value).sort().join(',');
  return (
    args.length === 1 &&
    fields(args[0]) === 'centsPerKwh,days,hoursPerDay,watts' &&
    fields(parsed(entry.expected)) === 'euros,kWh'
  );
}

function energyBoundary({ watts, hoursPerDay, days, centsPerKwh }) {
  const usage = [watts, hoursPerDay, days];
  if (![...usage, centsPerKwh].every(Number.isFinite)) return false;
  // Half a watt-hour, or half a cent on the bill in kWh. Never treat a
  // fractional factor or the order of the JSON keys as the result.
  return halfway(usage, [0]) || halfway([...usage, centsPerKwh], [0], 3);
}

export function completeModuleExamples(examples, brief) {
  checkedModuleExamples(examples);
  const target = examples.find(energyInterface);
  if (!target || !/\b(?:kwh|power|energy|electricity|watt\w*|billing|tariff)\b/i.test(brief))
    return checkedModuleExamples(examples, false, brief);
  const suite = [...examples];
  // Tenths of a watt and tenths of an hour yield hundredths of a Wh.
  // Round each final quantity independently with integer arithmetic.
  /** @type {Array<[string, number, number, number, number]>} */
  const cases = [
    ['Round the half watt-hour up for part-time use.', 247, 105, 10, 25],
    ['Price a small amount before rounding the displayed energy.', 196, 10, 1, 25],
    ['Round the half cent up on the unrounded bill.', 2900, 10, 1, 50]
  ];
  for (const [task, watts10, hours10, days, centsPerKwh] of cases) {
    const raw = watts10 * hours10 * days;
    const input = [{ watts: watts10 / 10, hoursPerDay: hours10 / 10, days, centsPerKwh }];
    const expected = {
      kWh: Math.floor((raw + 50) / 100) / 1000,
      euros: Math.floor((raw * centsPerKwh + 50000) / 100000) / 100
    };
    const same = suite.find(
      item =>
        item.module === target.module && item.exportName === target.exportName && key(parsed(item.args)) === key(input)
    );
    if (same) {
      if (same.throws || key(parsed(same.expected)) !== key(expected))
        throw fail('A proposed example conflicts with the exact energy or billing calculation.', 409);
    } else
      suite.push({
        module: target.module,
        exportName: target.exportName,
        task,
        args: JSON.stringify(input),
        expected: JSON.stringify(expected),
        throws: ''
      });
  }
  return checkedModuleExamples(suite, true, brief);
}

export function checkedModuleExamples(examples, combined = false, brief = '') {
  if (
    !Array.isArray(examples) ||
    examples.length < 2 ||
    (!combined && (examples.length > 32 || Buffer.byteLength(JSON.stringify(examples)) > 16384))
  )
    throw invalid();
  const inputs = new Map(),
    outputs = new Set();
  let fractions = false,
    boundary = false;
  for (const entry of examples) {
    if (
      !entry ||
      Object.keys(entry).length !== fields.length ||
      !fields.every(
        k =>
          Object.hasOwn(entry, k) &&
          typeof entry[k] === 'string' &&
          entry[k] === entry[k].trim() &&
          entry[k].length <= 1200 &&
          !/\p{Cc}/u.test(entry[k])
      ) ||
      !entry.task ||
      entry.task.length > 180 ||
      entry.module.length > 180 ||
      !/^(?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.m?js$/.test(entry.module) ||
      isSensitivePath(entry.module, { extra: /^node_modules$/i }) ||
      !/^[A-Za-z_$][\w$]{0,79}$/.test(entry.exportName) ||
      !['', 'RangeError', 'TypeError', 'SyntaxError', 'Error'].includes(entry.throws) ||
      !!entry.expected === !!entry.throws
    )
      throw invalid();
    const args = parsed(entry.args);
    if (!Array.isArray(args)) throw invalid();
    const result = entry.throws || key(parsed(entry.expected));
    const id = key([entry.module, entry.exportName, args]);
    if (inputs.has(id) && (!combined || inputs.get(id) !== result)) throw invalid();
    inputs.set(id, result);
    if (!entry.throws) {
      outputs.add(result);
      fractions ||= hasFraction(args);
      boundary ||= energyInterface(entry)
        ? energyBoundary(args[0])
        : halfway(numeric(args), numeric(parsed(entry.expected)));
    }
  }
  if (inputs.size < 2 || !outputs.size) throw invalid();
  if (needsFractions(brief) && (!fractions || outputs.size < 2 || (roundingRequired(brief) && !boundary)))
    throw fail(
      'Include distinct valid answers with fractional inputs. For rounding, describe and test a halfway value.',
      409
    );
  return examples;
}

// The candidate sees just one call. The expected result and the comparison
// stay in the host. A clean process exit alone cannot prove that a call ran.
const runner = `
import { readFileSync } from 'node:fs';
const {module, exportName, args, marker} = JSON.parse(readFileSync(0,'utf8'));
const send = process.stdout.write.bind(process.stdout);
const encode = JSON.stringify;
const fn = (await import('./' + module))[exportName];
if(typeof fn !== 'function') throw Error('Missing function');
let actual;
try {
  actual = {value: await fn(...args)};
} catch (error) {
  if(!(error instanceof Error)) throw Error('Expected an exception');
  actual = {throws: error.constructor.name};
}
const json = encode(actual, (key, value) => {
  if ((typeof value === 'number' && !Number.isFinite(value)) ||
      ['undefined','function','symbol'].includes(typeof value)) throw Error('Non-JSON result');
  return value;
});
send('\\n' + marker + json + '\\n');`;
export const moduleRunner = Object.freeze([
  process.execPath,
  '--max-old-space-size=96',
  '--input-type=module',
  '--eval',
  runner
]);

export async function checkModuleExamples(examples, files, run, checks) {
  for (const item of checkedModuleExamples(examples, true)) {
    const marker = randomUUID();
    let passed = false;
    if (Object.hasOwn(files, item.module) && files[item.module].size) {
      const result = await run(
        JSON.stringify({ module: item.module, exportName: item.exportName, args: parsed(item.args), marker })
      );
      if (result.passed) {
        const responses = result.runnerLog.split('\n').filter(line => line.startsWith(marker));
        if (responses.length === 1) {
          const actual = parsed(responses[0].slice(marker.length));
          passed = isDeepStrictEqual(actual, item.throws ? { throws: item.throws } : { value: parsed(item.expected) });
        }
      }
    }
    checks.push({
      name: item.task,
      kind: 'customer-module',
      digest: outcomeId(item),
      passed,
      ...(!passed
        ? { error: 'The approved example did not return its exact required result. Preserve the existing checks.' }
        : {})
    });
    if (!passed) return false;
  }
  return true;
}

export function provedModuleExamples(examples, checks) {
  const proofs = checks.filter(check => check.kind === 'customer-module');
  return (
    checkedModuleExamples(examples, true).length === proofs.length &&
    examples.every((item, i) => proofs[i].passed === true && proofs[i].digest === outcomeId(item))
  );
}
