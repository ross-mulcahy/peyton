import { cp, mkdir, mkdtemp, realpath, rm, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { appConnectorCheck, appConnectorSaveAsCheck, createAppConnectorManager } from './app-connector.mjs';
import { candidateBundle } from './integration-group.mjs';
import { bundleHash } from './desktop-recordings.mjs';
import { confined, signedSmoke } from './verification.mjs';
import { bundleIdentity } from './live-confirmation.mjs';
import {
  boundaryKey,
  testingScope,
  testingPolicy,
  hostControls,
  reserveLaunch,
  reserveTestingUse
} from './testing-permission.mjs';
import { routeMessage } from './verification-routing.mjs';
import { fail, id, now } from './store.mjs';
import { connectorProbe } from './connector-compatibility.mjs';

const changed = () => fail('The signed copy or its testing authority changed. Refresh the ticket.', 409);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
export const boundaryChecks = {
  caller: 'App connector rejects an untrusted caller before account access',
  destination: 'App connector rejects an unapproved destination before account access',
  replay: 'App connector rejects a repeated operation before account access',
  account: 'App connector rejects a changed account binding before account access'
};

// App-reported assertions are distinct from the host checks. A successful
// demo or an older live receipt is never evidence for a negative control.
export function boundaryResult(report, identity, scope) {
  const host = hostControls(scope);
  const fresh =
    report?.format === 'peyton-native-smoke' &&
    report.build === identity.build &&
    report.version === identity.version &&
    report.passed === true &&
    Array.isArray(report.checks) &&
    report.checks.every(c => c?.passed === true);
  const has = name => fresh && report.checks.filter(c => c.name === name).length === 1;
  const fixture = !!(has(appConnectorCheck) && (scope.policy.flow !== 'save-as' || has(appConnectorSaveAsCheck)));
  const missing = Object.entries(boundaryChecks)
    .filter(([, name]) => !has(name))
    .map(([k]) => k);
  return { host, fixture, missing, status: host && fixture && !missing.length ? 'passed' : 'held' };
}
export function boundaryDecision(store, p, t, c) {
  const scope = testingScope(p, t);
  if (!scope)
    return {
      route: {
        kind: 'boundary-held',
        owner: 'Peyton',
        boundary: true,
        title: 'Signed testing is unavailable',
        next: 'Check the approved connector, signing profile and isolated ticket folder before testing. No account access.'
      }
    };
  const key = boundaryKey(p, t, c),
    b = c.boundary?.key === key ? c.boundary : null;
  const build = 'Build ' + c.preparation.bundle.build;
  if (!b)
    return {
      boundaryOnly: true,
      route: {
        kind: 'boundary',
        title: 'Check permissions on ' + build,
        owner: 'Peyton',
        next: 'Run an offline mission to test the launcher and the signed app’s permission checks. No account access.'
      }
    };
  if (b.status !== 'passed') {
    const attempt = store.all('local_settings').find(r => r.id === 'verification-repair:' + key);
    if (attempt)
      return {
        route: {
          kind: 'repair-held',
          owner: 'Peyton',
          boundary: true,
          title: 'Correction · ' + attempt.stage,
          detail: [
            attempt.reason || 'Peyton is checking the saved copy or was interrupted.',
            attempt.diagnosedFailure?.exception,
            attempt.diagnosedFailure?.comparison?.outputSensitive &&
              'The same test passed with a different output location. The original location still needs to pass.'
          ]
            .filter(Boolean)
            .join(' · '),
          next: build + ' is preserved. No automatic repeat, account access or acceptance.'
        }
      };
    return {
      route: {
        kind: 'boundary-held',
        owner: 'Peyton',
        boundary: true,
        title: build + ' needs permission evidence',
        detail: b.fixture
          ? 'The signed attachment fixture passed. ' +
            b.host +
            ' requests outside the permitted scope were rejected by the launcher.'
          : 'The offline check did not establish a fresh signed app fixture.',
        next: b.missing?.length
          ? 'Peyton needs the app to show it rejects these cases before account access — ' +
            b.missing
              .map(
                k =>
                  ({
                    caller: 'untrusted caller',
                    destination: 'unapproved destination',
                    replay: 'repeated request',
                    account: 'changed account'
                  })[k]
              )
              .join(', ') +
            '. Live testing stays off. No permission is needed from you yet.'
          : 'Review the interrupted or incomplete local check. Live testing stays off.'
      }
    };
  }
  const policy = testingPolicy(store, p, t, c);
  const detail =
    'The launcher rejected ' + b.host + ' invalid requests. The signed app reported all four offline refusal checks.';
  if (!policy.eligible)
    return {
      route: {
        kind: 'boundary-held',
        owner: 'Peyton',
        boundary: true,
        title: build + ' needs current evidence',
        next: 'Recheck the signed app and its permission controls before allowing account access.'
      }
    };
  if (policy.attempted)
    return {
      route: {
        kind: 'testing-result',
        owner: 'Peyton',
        title:
          build +
          (policy.attempted === 'passed'
            ? ' passed the signed-in attachment check'
            : ' has an incomplete signed-in check'),
        detail,
        next:
          policy.attempted === 'passed'
            ? 'The saved file matched its receipt. Review the evidence before acceptance.'
            : policy.canRetry
              ? 'No request was sent. After restoring the account in the signed app, review one fresh launch on this ticket.'
              : policy.attempted === 'launching'
                ? 'Peyton reserved this build but did not confirm dispatch. Automatic reuse is on hold.'
                : 'The attempted operation will not repeat automatically.'
      }
    };
  if (policy.usable)
    return {
      testingVersion: policy.version,
      route: {
        kind: 'testing-ready',
        owner: 'Peyton',
        title: build + ' is ready for authenticated testing',
        detail,
        next: 'Select this ticket alone in an L4 mission to use its saved testing permission. Local-only missions cannot access the account.'
      }
    };
  return {
    route: {
      kind: 'permission',
      owner: 'You',
      title: build + ' passed offline permission checks',
      detail,
      next: policy.enabled
        ? 'The testing permission is on hold. Review it before allowing another test.'
        : 'Review the limited testing permission on this ticket to allow a signed-in attachment check.'
    }
  };
}

async function probe(app, p, prep, path, scope, signal, contract) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'peyton-check-')));
  try {
    const bundle = join(dir, prep.bundle.name),
      output = join(dir, 'output');
    await mkdir(output, { mode: 0o700 });
    await cp(path, bundle, { recursive: true, verbatimSymlinks: true });
    const identity = bundleIdentity({ path: dir }, prep.bundle.name);
    if (identity.sha256 !== prep.appHash || (await bundleHash(bundle)) !== prep.bundle.sha256) throw changed();
    const executable = await confined(
      dir,
      join(prep.bundle.name, 'Contents/MacOS', basename(p.testProfile.native.executable))
    );
    const challenge = contract && connectorProbe(output);
    const options = {
      root: dir,
      output,
      signal,
      native: true,
      workspace: app.dataDir,
      onEvent: () => {},
      ...(challenge ? { connectorEnv: challenge.env } : {})
    };
    const result = app.verificationOptions?.commandImpl
      ? await app.verificationOptions.commandImpl([executable, '--smoke-test'], options)
      : await signedSmoke(executable, options);
    if (!result.passed || (await bundleHash(bundle)) !== prep.bundle.sha256) throw changed();
    const file = await confined(dir, 'output/report.json');
    if ((await stat(file)).size > 1024 * 1024) throw changed();
    const report = JSON.parse(await readFile(file, 'utf8'));
    if (challenge && !challenge.accepts(report)) throw changed();
    return boundaryResult(report, identity, scope);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function verifyBoundary(app, p, copy, signal, current) {
  const { store } = app,
    t = store.get('tickets', copy.plan.ticketId);
  if (copy.preparation?.status !== 'passed' || !boundaryDecision(store, p, t, copy)?.boundaryOnly) return copy;
  const key = boundaryKey(p, t, copy);
  const guard = expected => {
    current();
    if (
      !same(store.get('local_settings', copy.id), expected) ||
      !same(store.get('tickets', t.id), t) ||
      !same(store.get('projects', p.id), p)
    )
      throw changed();
  };
  const validate = () => candidateBundle(app, p.id, copy.preparation.bundle.key);
  const path = await validate();
  guard(copy);
  const pending = store.put('local_settings', { ...copy, boundary: { key, status: 'pending', at: now() } });
  let result;
  try {
    result = await probe(app, p, copy.preparation, path, testingScope(p, t), signal, copy.correction?.contract);
    await validate();
    guard(pending);
  } catch {
    result = { status: 'held' };
  }
  if (!same(pending, store.get('local_settings', copy.id))) throw changed();
  const next = { ...copy, boundary: { ...result, key, at: now() } };
  const route = boundaryDecision(store, p, t, next).route;
  return store.put('local_settings', { ...next, verificationRoute: route, message: routeMessage(route) });
}

// The authenticated path is separate from the offline replay. It requires a
// selected mission pinned to a previously approved policy version.
export async function runScopedCheck(app, p, copy, state, signal, current) {
  const { store } = app,
    t = store.get('tickets', copy.plan.ticketId);
  const version = state.testingVersion;
  const operation = id(),
    scope = testingScope(p, t);
  const guard = () => {
    current();
    const m = app.autopilot.status(p.id);
    if (
      !version ||
      !scope ||
      m?.testingVersion !== version ||
      m.offlineRecovery ||
      m.status !== 'running' ||
      m.runId !== state.runId ||
      m.level !== 'L4' ||
      m.projectId !== p.id ||
      m.ticketIds.length !== 1 ||
      m.ticketIds[0] !== t.id ||
      !same(store.get('projects', p.id), p) ||
      !same(store.get('tickets', t.id), t) ||
      !same(store.get('local_settings', copy.id), copy)
    )
      throw changed();
    signal.throwIfAborted();
  };
  const fresh = () => {
    guard();
    const policy = testingPolicy(store, p, t, copy, Date.now(), operation);
    if (!policy.usable || policy.version !== version) throw changed();
  };
  const validate = () => candidateBundle(app, p.id, copy.preparation.bundle.key);
  const authorize = async () => {
    fresh();
    const bundle = await validate();
    if ((await realpath(scope.root)) !== scope.root) throw changed();
    const identity = bundleIdentity({ path: join(bundle, '..') }, basename(bundle));
    if (identity.sha256 !== copy.preparation.appHash) throw changed();
    fresh();
    return {
      scoped: true,
      grant: { id: version, projectId: p.id, appConnector: scope.policy },
      snapshot: {
        bundle,
        identity,
        root: scope.root,
        executable: join(bundle, 'Contents/MacOS', basename(p.testProfile.native.executable)),
        baseline: { id: copy.reviewRunId }
      }
    };
  };
  let use;
  const manager = createAppConnectorManager({
    ...app.scopedTestTransport,
    authorize,
    launched: () => {
      use = store.atomic(() => {
        fresh();
        return reserveLaunch(store, p, t, copy, version, operation);
      });
    }
  });
  const stop = () => manager.close();
  signal.addEventListener('abort', stop, { once: true });
  try {
    const session = await manager.prepare(t.id);
    while (session.state === 'connecting' && !session.closed) {
      await delay(100, undefined, { signal });
      fresh();
    }
    if (session.state !== 'ready' || session.closed) throw changed();
    const receipt = await manager.execute(t.id, operation, {
      signal,
      onSent: (frame, account) => {
        use = store.atomic(() => {
          fresh();
          return reserveTestingUse(store, p, t, copy, version, operation, frame, account);
        });
      }
    });
    await validate();
    guard();
    const policy = testingPolicy(store, p, t, copy);
    if (
      !use ||
      !receipt.passed ||
      policy.version !== version ||
      !policy.enabled ||
      Date.parse(policy.expiresAt) <= Date.now()
    )
      throw changed();
    if (!same(store.get('local_settings', use.id), use) || use.status !== 'attempted') throw changed();
    store.put('local_settings', { ...use, status: 'passed', at: now() });
  } catch {
    if (!use) throw fail('The app did not establish a scoped signed-in session. No attachment request sent.', 409);
  } finally {
    signal.removeEventListener('abort', stop);
    manager.close();
  }
  guard();
  const route = boundaryDecision(store, p, t, copy).route;
  return store.put('local_settings', { ...copy, verificationRoute: route, message: routeMessage(route) });
}
