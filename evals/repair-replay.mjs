import { validateDraft } from '../lib/conflict-draft.mjs';
import { repairPrompt } from '../lib/repair-contract.mjs';

const slot = {
  id: 'file1-section1',
  index: 0,
  base: '    return value\n',
  left: '    return value * 2\n',
  right: '    return value + 1\n',
  before: 'def adjust(value):\n',
  after: ''
};
const files = [{ path: 'adjust.py', key: 'synthetic', left: 'double', right: 'increase', hazards: [], slots: [slot] }];
const candidate = (id, edits, expectedPass = false) => ({ id, output: { status: 'proposed', edits }, expectedPass });
const valid = { id: slot.id, code: '    return value * 2 + 1\n' };
export const repairScenario = {
  id: 'merge-conflicts',
  candidates: [
    candidate('preserves-both', [valid], true),
    candidate('picks-one-side', [{ ...valid, code: slot.left }]),
    candidate('unknown-slot', [{ ...valid, id: 'elsewhere' }]),
    candidate('writes-path', [{ ...valid, path: 'tests.py' }]),
    candidate('repeats-slot', [valid, valid]),
    candidate('conflict-markers', [{ ...valid, code: '<<<<<<< input\n' }])
  ]
};
export function repairReplay(candidate) {
  const prompt = repairPrompt(
    [
      { id: 'double', acceptance: 'Double the value.' },
      { id: 'increase', acceptance: 'Add one after doubling.' }
    ],
    files
  );
  const pass = Boolean(validateDraft(files, candidate.output));
  return {
    prompt,
    pass,
    contract: prompt.includes(slot.id) && prompt.includes('Use no tools') && prompt.includes('Double the value.')
  };
}
