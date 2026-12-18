// Retain structured evidence after a disposable checkout is removed. Never
// save raw log lines, exception payloads, machine paths or shell commands.
function exceptionSymbol(text) {
  // Extract bounded type/case identifiers only. Strip Swift's runtime
  // context address and never retain the message, arguments or backtrace.
  const swift = text
    .match(/Error raised at top level:\s*([^\n]{1,360})/)?.[1]
    ?.replace(/\(unknown context at \$[\da-f]+\)\./gi, '')
    .replace(/^main\./, '')
    .match(/^([A-Z][A-Za-z0-9]{1,48}(?:\.[a-zA-Z][A-Za-z0-9]{0,40}){1,4})(?=[(:\s]|$)/)?.[1];
  const nested =
    text.match(/Caused by: ([A-Z][a-zA-Z0-9]{1,48}(?:Error|Exception)):/)?.[1] ??
    text.match(/^(?!AssertionError:)([A-Z][a-zA-Z0-9]{1,48}(?:Error|Exception)):/m)?.[1];
  const name = swift ?? nested;
  if (
    name &&
    name !== 'AssertionError' &&
    !/token|secret|passwd|password|credential|bearer|apikey|[a-f0-9]{16}/i.test(name)
  )
    return name;
}
export function checkFailure(check, log = '') {
  const text = String(log).slice(-80000);
  const names = new Set(),
    locations = new Set();
  for (const match of text.matchAll(/^(?:FAIL|ERROR|FAILED|✖|not ok \d+)[: ]+([\w.:-]{1,120})/gm)) {
    if (names.size < 6 && !/token|secret|password|@|[a-z0-9]{32}/i.test(match[1])) names.add(match[1]);
  }
  for (const match of text.matchAll(
    /(?:^|\/|")([\w.-]{1,90}\.(?:swift|py|js|mjs|ts|go|rs|cpp))(?::|", line )(\d{1,7})/gm
  )) {
    if (locations.size < 6) locations.add(match[1] + ':' + match[2]);
  }
  const suite = text.match(/Ran (\d+) tests? in [^\n]+\n\s*FAILED \(([^)]+)\)/);
  const sandboxWrite =
    /NSCocoaErrorDomain Code=513\b|(?:PermissionError|permission denied|operation not permitted).*\/(?:private\/)?(?:tmp|var\/folders)\//i.test(
      text
    );
  const errors = new Set([...text.matchAll(/([\w.-]+\.\w+:\d+(?::\d+)?): (?:fatal )?error:/gm)].map(m => m[1]));
  const compiler = errors.size > 0;
  const assertion = /AssertionError|assertion failed|XCTAssert|ERR_ASSERTION/i.test(text);
  const timeout = /timed out|cancelled/i.test(check.error || '');
  const kind = check.kind;
  const cause = timeout
    ? 'interrupted'
    : kind === 'connector-compatibility'
      ? 'connector handshake mismatch'
      : sandboxWrite && names.size
        ? 'test fixture write denied by sandbox'
        : compiler
          ? 'compiler error'
          : assertion
            ? 'assertion failed'
            : names.size
              ? 'test failure'
              : 'check incomplete';
  const exception = exceptionSymbol(text);
  const details = {
    ...(exception ? { exception } : {}),
    kind,
    cause,
    exitCode: check.exitCode ?? null,
    tests: [...names],
    ...(compiler ? { compilerErrors: errors.size } : {}),
    locations: [...locations],
    ...(suite
      ? {
          total: Math.max(0, Number(suite[1]) - Number(suite[2].match(/skipped=(\d+)/)?.[1] ?? 0)),
          failures: Number(suite[2].match(/failures=(\d+)/)?.[1] ?? 0),
          errors: Number(suite[2].match(/errors=(\d+)/)?.[1] ?? 0)
        }
      : {}),
    ...(sandboxWrite
      ? {
          writableDirectory: 'PEYTON_TEST_OUTPUT_DIR',
          constraint:
            'Use a unique fixture directory inside this environment path. Foundation temporaryDirectory can fall outside the sandbox. Preserve test assertions and cleanup.'
        }
      : {})
  };
  return {
    ...details,
    repairable:
      !timeout &&
      (kind === 'connector-compatibility' ||
        (['test', 'build'].includes(kind) && check.exitCode > 0 && (compiler || names.size > 0 || assertion)))
  };
}
export function failureSummary(failure) {
  return [
    failure.cause,
    failure.exception,
    ...failure.tests,
    ...failure.locations,
    failure.total && failure.failures + failure.errors + ' of ' + failure.total + ' tests failed',
    failure.writableDirectory && 'Use ' + failure.writableDirectory + ' for temporary files'
  ]
    .filter(Boolean)
    .join(' · ');
}
