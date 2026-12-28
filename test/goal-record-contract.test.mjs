import test from 'node:test';
import assert from 'node:assert/strict';
import { cloudInstructions } from '../lib/goal-cloud-contract.mjs';

test('only persistent self-hosted apps plan host-managed record relationships', () => {
  const hosted = { goalApi: true, goalSelfHosted: true, goalPersistent: true };
  for (const type of ['scope', 'execute', 'review']) {
    for (const project of [hosted, { ...hosted, previousProjectId: 'prior' }]) {
      const guidance = cloudInstructions(project, type);
      assert.match(guidance, /"references":\{"assets":\{"teamId":"teams"\}\}/);
      assert.match(guidance, /Archived targets remain valid/);
      assert.match(guidance, /Missing targets return 400/);
      assert.match(guidance, /Do not write migrations/);
      for (const key of Object.keys(hosted))
        assert.doesNotMatch(cloudInstructions({ ...project, [key]: false }, type), /"references"/);
    }
  }
});
