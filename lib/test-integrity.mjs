import { stripVTControlCharacters } from 'node:util';
// Cheap, deterministic evidence about tests. These are signals, not a proof of test quality.
export const isTestFile = path =>
  /(?:^|\/)(?:test|tests|spec|__tests__)\/.*\.(?:[cm]?[jt]sx?|py|go|rs|rb|java|swift)$|(?:\.(?:test|spec)\.[cm]?[jt]sx?|(?:^|\/)test[_-][^/]+\.(?:py|swift)|(?:^|\/)[^/]+(?:Tests?|Spec)\.swift|_test\.(?:py|go)|_spec\.rb)$/.test(
    path
  );

// Mask comments and strings so documentation and test descriptions do not become focus markers.
function codeOnly(text) {
  return text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`/g, value =>
    value.replace(/[^\n]/g, ' ')
  );
}
const count = (text, pattern) => [...text.matchAll(pattern)].length;
const focus =
  /\b(?:test|it|describe|suite|context)(?:\s*\.\s*concurrent)?\s*\.\s*only(?:\s*\.\s*(?:each|concurrent))?\s*\(/g;
const skip = /\b(?:test|it|describe|suite|context)\s*\.\s*(?:skip|todo)\s*\(|\b(?:xit|xdescribe|xtest)\s*\(/g;
const assertion = /\b(?:assert|expect|XCTAssert\w*)\s*(?:\.|\()/g;

/** @param {{ path: string, before?: Buffer | null, after?: Buffer | null }[]} changes */
export function assessTestChanges(changes) {
  const findings = [];
  for (const { path, before, after } of changes) {
    if (!isTestFile(path)) continue;
    const old = before?.toString('utf8') ?? '',
      next = after?.toString('utf8') ?? '';
    const a = codeOnly(old),
      b = codeOnly(next);
    if (
      count(b, focus) > count(a, focus) ||
      count(b, /\b(?:fit|fdescribe)\s*\(/g) > count(a, /\b(?:fit|fdescribe)\s*\(/g)
    )
      findings.push({
        kind: 'focused_test',
        path,
        blocking: true,
        text: 'A new focused test can exclude the rest of the suite.'
      });
    if (before && !after)
      findings.push({
        kind: 'deleted_test',
        path,
        blocking: false,
        text: 'A test file was deleted or moved out of the test suite. Review its replacement coverage.'
      });
    if (
      count(b, skip) > count(a, skip) ||
      count(next, /@pytest\.mark\.(?:skip|skipif|xfail)|#\[ignore\]/g) >
        count(old, /@pytest\.mark\.(?:skip|skipif|xfail)|#\[ignore\]/g)
    )
      findings.push({ kind: 'skipped_test', path, blocking: false, text: 'New skipped or todo tests need review.' });
    if (after && count(a, assertion) > 0 && count(b, assertion) === 0)
      findings.push({
        kind: 'removed_assertions',
        path,
        blocking: false,
        text: 'This test file had assertions before the run and now has none.'
      });
  }
  return {
    passed: !findings.some(f => f.blocking),
    findings: [...new Map(findings.map(f => [`${f.kind}:${f.path}`, f])).values()].slice(0, 100),
    limitations:
      'Textual signals only; helper assertions, runner configuration and other test styles may need independent review.'
  };
}

// Goal profiles have fixed runners, so require their final summary. Logs from
// the product (including other test frameworks) cannot substitute for it.
export function goalTestSignal(log, runtime = 'node') {
  const tail = stripVTControlCharacters(String(log ?? '').slice(-8000))
    .replaceAll('\r', '')
    .trimEnd();
  const unknown = { status: 'unknown', count: null };
  let count;
  if (runtime === 'python') {
    const result =
      /(?:^|\n)Ran (\d+) tests? in [\d.]+s\n\n?OK(?: \((?:skipped=(\d+))?(?:, )?(?:expected failures=(\d+))?\))?$/.exec(
        tail
      );
    if (!result) return unknown;
    count = Number(result[1]) - Number(result[2] ?? 0) - Number(result[3] ?? 0);
  } else {
    const result =
      /(?:^|\n)(#|ℹ) tests (\d+)\n\1 suites \d+\n\1 pass (\d+)\n\1 fail 0\n\1 cancelled 0\n\1 skipped (\d+)\n\1 todo (\d+)\n\1 duration_ms [\d.]+$/.exec(
        tail
      );
    if (!result || Number(result[2]) !== Number(result[3]) + Number(result[4]) + Number(result[5])) return unknown;
    count = Number(result[3]);
  }
  if (!Number.isSafeInteger(count) || count < 0) return unknown;
  return { status: count > 0 ? 'observed' : 'zero', count };
}

// A count is observed only when a supported runner actually reports it. Missing output stays unknown.
export function testRunSignal(log) {
  const tail = stripVTControlCharacters(String(log ?? ''))
    .split('\n')
    .slice(-100)
    .join('\n');
  const positive = [
    ...tail.matchAll(/(?:#\s*pass\s+(\d+)|[ℹ✔]\s*pass\s+(\d+)|(\d+)\s+(?:passed|passing|examples?)\b)/gi)
  ]
    .map(m => Number(m.slice(1).find(x => x !== undefined)))
    .filter(n => n > 0);
  const unittestCount = Number(/\bRan\s+(\d+)\s+tests?\b/.exec(tail)?.[1] ?? 0);
  const unittestSkipped = Number(/\bOK\s*\(skipped=(\d+)\)/.exec(tail)?.[1] ?? 0);
  if (unittestCount > unittestSkipped) positive.push(unittestCount - unittestSkipped);
  // TAP's "ok 1 ... # SKIP" is not Go's package result, and discovered Rust
  // tests are not necessarily executed. Count only an actual runner result.
  if (positive.length || /^ok\s+\S+\s+(?:\d+(?:\.\d+)?s|\(cached\))(?:\s+coverage:.*)?$/m.test(tail))
    return { status: 'observed', count: positive.length ? Math.max(...positive) : null };
  const zero =
    /No test(?: files|s)? (?:found|available)|no tests ran|collected 0 items|\b0 passing\b|\b0 examples\b|\brunning 0 tests\b|\bRan 0 tests\b|\[no test (?:files|s to run)\]|(?:#|ℹ)\s*tests\s+0\b|Tests?:?\s+0\s+(?:passed|total)|Tests?:?\s+\d+\s+(?:skipped|todo)|No tests executed!/i.test(
      tail
    ) ||
    (/(?:#|ℹ)\s*pass\s+0\b/.test(tail) && /(?:#|ℹ)\s*skipped\s+[1-9]\d*/.test(tail)) ||
    (unittestCount > 0 && unittestCount === unittestSkipped) ||
    /\b0 passed;\s*0 failed;\s*[1-9]\d* ignored/.test(tail);
  return { status: zero ? 'zero' : 'unknown', count: zero ? 0 : null };
}
