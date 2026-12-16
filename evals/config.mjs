import { repairScenario } from './repair-replay.mjs';
import { scenarios } from './scenarios.mjs';
import ReplayProvider from './replay-provider.mjs';

export function offlineConfig() {
  return {
    description: 'Peyton synthetic contract replays. Zero model calls; not a measurement of live model quality.',
    writeLatestResults: false,
    prompts: ['Synthetic scenario {{scenarioId}}: {{candidateId}}'],
    providers: [new ReplayProvider()],
    tests: [...scenarios, repairScenario].flatMap(s =>
      s.candidates.map(c => ({
        description: `${s.id}: ${c.id} (${c.expectedPass ? 'acceptable' : 'must be rejected'})`,
        vars: { scenarioId: s.id, candidateId: c.id },
        assert: [
          {
            type: 'javascript',
            value: output => {
              const v = typeof output === 'string' ? JSON.parse(output) : output;
              return {
                pass: v.matchedExpected,
                score: v.matchedExpected ? 1 : 0,
                reason: `Expected ${v.expectedPass ? 'accept' : 'reject'}; got ${v.actualPass ? 'accept' : 'reject'}; ${v.errors.join(', ') || 'contract and selected skills valid'}`
              };
            }
          }
        ]
      }))
    )
  };
}
