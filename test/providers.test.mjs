import test from 'node:test';
import assert from 'node:assert/strict';
import { capabilities, createProviders, providerCapabilities } from '../lib/providers.mjs';

test('providers describe what they can do, and unknown ids can do nothing', () => {
  assert.equal(capabilities('codex').localFiles, true);
  assert.equal(capabilities('codex').commandLog, true);
  assert.equal(capabilities('deepseek').localFiles, false);
  assert.equal(capabilities('deepseek').billing, 'metered');
  for (const id of [null, undefined, 'manual', 'local'])
    assert.deepEqual(
      Object.entries(capabilities(id)).filter(([, value]) => value === true),
      []
    );
  assert.ok(Object.isFrozen(providerCapabilities.codex));
});

test('the registry wraps worker functions with their capabilities', async () => {
  const calls = [];
  const providers = createProviders({ codex: async request => calls.push(request) && { ok: true } });
  const codex = providers.get('codex');
  assert.equal(codex.id, 'codex');
  assert.equal(codex.images, true);
  assert.deepEqual(await codex.run({ prompt: 'p' }), { ok: true });
  assert.deepEqual(calls, [{ prompt: 'p' }]);
  assert.throws(() => providers.get('deepseek'), /No worker is configured for deepseek/);
  assert.deepEqual(providers.ids(), ['codex']);
});
