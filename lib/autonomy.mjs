import { fail } from './store.mjs';

// How much Peyton may do on a project without asking the owner.
// Every level keeps the same hard gates: new permissions, paid work beyond the
// owner's allowance, scope or requirement changes, answering its own questions,
// real-service confirmation and publishing always wait for the owner.
export const autonomyLevels = [
  {
    id: 'L0',
    label: 'L0 · Ask',
    summary: 'Run one phase, then pause for you before the next.',
    available: true
  },
  {
    id: 'L1',
    label: 'L1 · Continue',
    summary:
      'Run a started ticket through its assigned phases, Peyton’s checks, fix attempts and independent review, pausing at every gate.',
    available: true
  },
  {
    id: 'L2',
    label: 'L2 · Ticket autopilot',
    summary: 'Tickets that pass every Peyton-owned check unblock dependent tickets without waiting for you.',
    available: false
  },
  {
    id: 'L3',
    label: 'L3 · Project autopilot',
    summary: 'After you import the scoped tickets, Peyton runs the whole project and stops on the first gate.',
    available: false
  }
];
export const defaultAutonomy = 'L1';

/** @param {{ autonomy?: string } | null | undefined} project */
export function autonomyLevel(project) {
  return autonomyLevels.some(level => level.id === project?.autonomy) ? project.autonomy : defaultAutonomy;
}

/** @param {unknown} value */
export function validateAutonomy(value) {
  if (value === undefined || value === null || value === '') return defaultAutonomy;
  const level = autonomyLevels.find(item => item.id === value);
  if (!level) throw fail('Choose an autonomy level from L0 to L3.');
  if (!level.available) throw fail(`${level.label} is not available yet.`);
  return level.id;
}

// L0 never continues past a phase on its own, whatever mode the queue entry asked for.
/** @param {{ autonomy?: string } | null | undefined} project @param {string} [requested] */
export function queueMode(project, requested) {
  if (autonomyLevel(project) === 'L0') return 'one';
  return requested ?? 'continue';
}
