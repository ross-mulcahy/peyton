import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
const root = new URL('../skills/', import.meta.url);
export const skillPolicyVersion = 'peyton-skills-v1';
const known = new Set([
  'peyton-scope',
  'peyton-build',
  'peyton-verify',
  'peyton-diagnose',
  'peyton-review',
  'peyton-report'
]);
export function skillIds({ type, phase, ticket, history = [] }) {
  let primary;
  if (type === 'scope') primary = 'peyton-scope';
  else if (type === 'decision') primary = 'peyton-review';
  else if (/^(?:automated |local )?(?:verify|verification|tests?|testing|qa)$/i.test(phase?.name?.trim() ?? ''))
    primary = 'peyton-verify';
  else if (
    /diagnos|debug|triage|investigat/i.test(phase?.name ?? '') ||
    ticket?.condition === 'workflow_loop' ||
    history.at(-1)?.status === 'failed'
  )
    primary = 'peyton-diagnose';
  else primary = 'peyton-build';
  return [primary, 'peyton-report'];
}
export function readSkill(name) {
  if (!known.has(name)) throw Error('Unknown bundled Peyton skill.');
  const path = new URL(`${name}/SKILL.md`, root),
    source = readFileSync(path, 'utf8');
  const match = source.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (
    !match ||
    !match[1].includes(`name: ${name}`) ||
    !/^description: .+/m.test(match[1]) ||
    Buffer.byteLength(source) > 8000
  )
    throw Error(`Invalid bundled skill: ${name}`);
  return {
    id: name,
    sha256: createHash('sha256').update(source).digest('hex'),
    body: match[2].trim(),
    path: fileURLToPath(path)
  };
}
export function selectedSkills(input) {
  return skillIds(input).map(name => readSkill(name));
}
export function skillInstructions(input) {
  return selectedSkills(input)
    .map(s => `\nBUNDLED SKILL ${s.id} (${s.sha256}):\n${s.body}\n`)
    .join('');
}
