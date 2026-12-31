import { fail } from './store.mjs';

const names = [
  /^(?:w|watts?|wattage|power(?:watts?|w)?)$/,
  /^(?:h|hours?|hrs?|dailyhours|hoursperday|runtimehours)$/,
  /^(?:d|days?|daycount|numberofdays)$/,
  /^(?:c|rate|tariff|price|cents|(?:price|rate)?centsperkwh|centskwh|ratecents|priceperkwh)$/,
  /^(?:kwh|energy(?:kwh)?|usage(?:kwh)?|consumption)$/,
  /^(?:eur|euros?|cost(?:eur|euros)?|price|bill|amount|total(?:cost)?)$/
];
const objectKeys = value => (value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value) : []);
const matches = (key, index) => names[index].test(key.toLowerCase().replace(/[_-]/g, ''));

// Field names constrain the possible mappings. For unfamiliar names we
// also need the proposed answers to uniquely identify the units and roles.
function mappings(keys, offset) {
  if (!keys.length) return [[]];
  const known = keys.filter(k => matches(k, offset));
  const options = known.length
    ? known
    : keys.filter(
        k => !names.slice(offset + 1, offset + keys.length).some(re => re.test(k.toLowerCase().replace(/[_-]/g, '')))
      );
  return options.flatMap(k =>
    mappings(
      keys.filter(x => x !== k),
      offset + 1
    ).map(rest => [k, ...rest])
  );
}

export function energyShape(args, result) {
  const inputs = objectKeys(args[0]),
    outputs = objectKeys(result);
  if (args.length !== 1 || inputs.length !== 4 || outputs.length !== 2) return [];
  return mappings(inputs, 0).flatMap(input => mappings(outputs, 4).map(output => [...input, ...output]));
}

export function energyContract(examples, brief) {
  if (!/\b(?:kwh|power|energy|electricity|watt\w*|billing|tariff)\b/i.test(brief)) return;
  const valid = examples.filter(e => !e.throws);
  for (const target of valid) {
    const shapes = energyShape(JSON.parse(target.args), JSON.parse(target.expected));
    if (!shapes.length) continue;
    const cases = valid.filter(e => e.module === target.module && e.exportName === target.exportName);
    const candidates = shapes.filter(([w, h, d, c, k, e]) =>
      cases.every(item => {
        const [input] = JSON.parse(item.args);
        const output = JSON.parse(item.expected);
        if (!input || !output || ![input[w], input[h], input[d], input[c], output[k], output[e]].every(Number.isFinite))
          return false;
        const raw = (input[w] * input[h] * input[d]) / 1000;
        return (
          input[h] <= 24 &&
          Number.isInteger(input[d]) &&
          Math.abs(raw - output[k]) <= 0.0005000001 &&
          Math.abs((raw * input[c]) / 100 - output[e]) < 0.0100000001
        );
      })
    );
    if (candidates.length === 1) return { target, fields: candidates[0] };
    if (candidates.length || shapes.some(shape => shape.every(matches)))
      throw fail(
        'Use examples that identify the power, hours, days, price per kWh, energy and bill unambiguously.',
        409
      );
  }
}

// Distinguish the rule for the final bill from the display of energy.
// A prohibition alone cannot select a rule, even if a README has a default.
const money =
  /\b(?:bills?|billing|cents?|penny|charges?|costs?|euros?|payments?|prices?|money|tariffs?|currency|invoice|totals?)\b/;
const negative = /\b(?:not|cannot|never|no|without|avoid|instead of|rather than|\w+n['’]t)\b/;
function billingDirection(clause) {
  const tie = clause.match(/\b(?:half(?: (?:a )?cent)?|halfway|ties?) (?:round(?:ed)? )?(down|up)\b/);
  if (tie) return 'half ' + tie[1];
  const direction = clause.match(
    /\bround(?:ed|ing|s)?(?: (?:the |each |every |final |total |whole |a |nearest )*(?:it|bills?|costs?|amounts?|prices?|totals?|charges?|payments?|cents?|euros?))? (?:always )?(?:half )?(down|up)\b/
  );
  if (direction) return /\b(?:half (?:a )?cent|halfway|ties?)\b/.test(clause) ? 'half ' + direction[1] : direction[1];
  if (/\b(?:floor|truncate|round(?:ed)? towards? zero)\b/.test(clause)) return 'down';
  if (/\b(?:half (?:to )?even|banker.s rounding)\b/.test(clause)) return 'even';
  if (/\bnearest (?:whole )?(?:cent|penny)\b/.test(clause)) return 'nearest';
}

function billRule(text) {
  const rules = new Set(),
    prohibited = new Set();
  const quantity = /\b(?:energy|usage|consumption|kwh|watts?|hours?|minutes?|days?)\b/;
  const rounding = /\b(?:round(?:ing|ed|s)?|half(?:way)?|ties?|truncate|floor (?:it|the result))\b/;
  const precision = /\b(?:decimals?|decimal places?|digits?|precision)\b/;
  let followUp = false;
  for (const sentence of text
    .toLowerCase()
    .replace(/[-_]/g, ' ')
    .split(/[.!?;\n]+/)) {
    if (!sentence.trim()) continue;
    // Display precision may come between the bill and its rounding rule.
    // A switch to a different quantity ends that chain.
    const billing = money.test(sentence);
    const continuation = followUp && !quantity.test(sentence);
    followUp = billing || (continuation && precision.test(sentence));
    if (!billing && !(continuation && rounding.test(sentence))) continue;
    for (const part of sentence.split(/,|\bbut\b|\band (?=round)|\binstead\b(?! of)/)) {
      const clause = part.trim().replace(/\s+/g, ' ');
      if (!money.test(clause) && quantity.test(clause)) continue;
      const rule = billingDirection(clause);
      if (rule) (negative.test(clause) ? prohibited : rules).add(rule);
      else {
        // A ban on rounding the amount needs clarification. An unrelated
        // visual request such as “no rounded corners” supplies no rule.
        const target = clause.match(/\bround(?:ed|ing|s)?\b\s*(.*)$/)?.[1];
        if (target === undefined || !negative.test(clause)) continue;
        if (target && !money.test(target) && !/^(?:it|this|that|to|the result|the amount|please)\b/.test(target))
          continue;
        prohibited.add('unspecified');
      }
      followUp = true;
    }
  }
  // An explicit tie breaker refines "nearest".
  if (rules.has('nearest') && ['half up', 'half down', 'even'].some(rule => rules.has(rule))) rules.delete('nearest');
  const [direction] = rules;
  const rule = direction === 'nearest' ? 'half up' : direction;
  if ((!rule && prohibited.size) || prohibited.has('unspecified'))
    throw fail(
      'Which rounding rule should Peyton use for the final bill? Specify a direction or how to round to the nearest cent.',
      409
    );
  if (rules.size > 1 || prohibited.has(rule) || (prohibited.has('nearest') && !['up', 'down'].includes(rule)))
    throw fail(
      'The billing instructions give conflicting rounding directions. Specify one rule for the final bill.',
      409
    );
  return rule;
}

export function energyCases(fields, brief, readme) {
  const rule = billRule(brief) ?? billRule(readme) ?? 'half up';
  const [watts, hours, days, rate, energy, cost] = fields;
  // Hundredths of an hour, tenths of a watt and hundredths of a cent.
  // All intermediate products below are exact safe integers.
  const scale = 100000000;
  function cents(n) {
    const whole = Math.floor(n / scale),
      rest = n % scale;
    if (rule === 'down') return whole;
    if (rule === 'up') return whole + Number(rest > 0);
    if (rest === scale / 2) return whole + (rule === 'even' ? whole % 2 : Number(rule === 'half up'));
    return whole + Number(rest > scale / 2);
  }
  /** @type {Array<[string, number, number, number, number]>} */
  const cases = [
    ['Round the half watt-hour up for part-time use.', 247, 1050, 10, 2500],
    [
      'Price a small amount before rounding the displayed energy.',
      rule === 'down' ? 396 : rule === 'up' ? 204 : 196,
      100,
      1,
      2500
    ],
    ['Apply the billing rule to an exact half cent.', 2900, 100, 1, 5000],
    ['Use exactly fifteen minutes at the stated rate.', 10000, 25, 1, 4000],
    ['Keep the fractional tariff until the final bill.', 1000, 1000, 10, 2875]
  ];
  return cases.map(([task, w, h, d, c]) => {
    const raw = w * h * d;
    return {
      task,
      input: [{ [watts]: w / 10, [hours]: h / 100, [days]: d, [rate]: c / 100 }],
      expected: { [energy]: Math.floor((raw + 500) / 1000) / 1000, [cost]: cents(raw * c) / 100 }
    };
  });
}
