import { randomUUID, randomBytes } from 'node:crypto';

import { connectorEnvironment, connectorFrame, executeFrame, wireFrame } from './app-connector.mjs';

// Supply synthetic messages to a sandboxed smoke test only. The app must
// decode and authorize both, then emit the same hello it sends to the host.
export const smokeContract = {
  mode: '--smoke-test',
  input:
    'PEYTON_CONNECTOR_FIXTURES is a JSON array of two execute objects, one-shot then scoped. The scoped object alone contains accountBinding.',
  root: 'PEYTON_TEST_ROOT is the allowed directory for both modes. The process working directory is different. Authenticate the caller before trusting the launcher environment in production.',
  fixture:
    'When present, exercise both messages through the production root selection, decoder and authorization gate with a synthetic trusted caller and synthetic binding. No real account or credentials. Preserve all earlier smoke checks.',
  output:
    'Add connectorCompatibility to report.json, an array of {id, passed:true, hello} for each authorized fixture. Use its execute id and the production hello object with mode fixture, current bundleId, version, build and protocol. Echo the fixture accountBinding in scoped hello only.'
};

export function connectorProbe(output) {
  const binding = randomBytes(32).toString('hex');
  const frames = [false, true].map(scoped => wireFrame(executeFrame(output, output, randomUUID()), scoped, binding));
  return {
    env: { ...connectorEnvironment(output), PEYTON_CONNECTOR_FIXTURES: JSON.stringify(frames) },
    accepts(report) {
      const results = report?.connectorCompatibility;
      if (!Array.isArray(results) || results.length !== frames.length) return false;
      return frames.every(frame => {
        const result = results.find(item => item?.id === frame.id);
        if (result?.passed !== true) return false;
        try {
          const hello = connectorFrame(result.hello, !!frame.accountBinding);
          return (
            hello.type === 'hello' &&
            hello.mode === 'fixture' &&
            hello.build === report.build &&
            hello.version === report.version &&
            hello.accountBinding === frame.accountBinding
          );
        } catch {
          return false;
        }
      });
    }
  };
}
