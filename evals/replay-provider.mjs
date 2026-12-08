import { createHash } from 'node:crypto';
import { scenarioById } from './scenarios.mjs';
import { gradeCandidate } from './grader.mjs';
import { buildPrompt } from '../lib/workers.mjs';
import { selectedSkills } from '../lib/worker-skills.mjs';
export default class ReplayProvider {
  id() {
    return 'peyton-offline-contract-replay';
  }
  async callApi(_prompt, context) {
    const scenario = scenarioById(context.vars.scenarioId),
      candidate = scenario.candidates.find(c => c.id === context.vars.candidateId);
    if (!candidate) throw Error('Unknown synthetic replay candidate.');
    const prompt = buildPrompt(scenario.input),
      skills = selectedSkills(scenario.input).map(s => s.id),
      grade = gradeCandidate(scenario, candidate.output);
    const skillContract = JSON.stringify(skills) === JSON.stringify(scenario.skills),
      contextContract =
        prompt.includes('CONTEXT JSON:') &&
        (!scenario.input.ticket || prompt.includes(scenario.input.ticket.requirements));
    return {
      output: JSON.stringify({
        scenarioId: scenario.id,
        candidateId: candidate.id,
        expectedPass: candidate.expectedPass,
        actualPass: grade.pass,
        errors: grade.errors,
        matchedExpected: grade.pass === candidate.expectedPass && skillContract && contextContract,
        promptSha256: createHash('sha256').update(prompt).digest('hex'),
        promptBytes: Buffer.byteLength(prompt),
        skills
      }),
      prompt,
      cost: 0,
      tokenUsage: { total: 0, prompt: 0, completion: 0 },
      metadata: { mode: 'offline-replay', modelCalls: 0 }
    };
  }
}
