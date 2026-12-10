const fail = (/** @type {string} */ message) => Object.assign(new Error(message), { status: 400 });

// How long one worker run may take before Peyton stops it. Each project can set
// its own limit; projects that don't use 15 minutes.
export const defaultRunMinutes = 15;
export const minRunMinutes = 5;
export const maxRunMinutes = 240;

/**
 * Validates a time limit in whole minutes. Empty means "use the default" (null).
 * @param {unknown} value
 * @param {string} [label]
 * @returns {number | null}
 */
export function runMinutes(value, label = 'Run time limit') {
  if (value === undefined || value === null || value === '') return null;
  const minutes = typeof value === 'string' ? Number(value.trim()) : value;
  if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < minRunMinutes || minutes > maxRunMinutes)
    throw fail(`${label} must be a whole number of minutes from ${minRunMinutes} to ${maxRunMinutes}.`);
  return minutes;
}

/**
 * The limit for a run: the project's own, else the default.
 * A stored value that is out of range is ignored rather than trusted.
 * @param {{ runTimeLimitMinutes?: unknown } | null | undefined} project
 */
export function runTimeLimit(project) {
  const valid = value => {
    try {
      return runMinutes(value);
    } catch {
      return null;
    }
  };
  const minutes = valid(project?.runTimeLimitMinutes) ?? defaultRunMinutes;
  return { minutes, ms: minutes * 60 * 1000, message: `Time limit reached (${minutes} minutes).` };
}
