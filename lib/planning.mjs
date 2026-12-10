import { fail, text, choice } from './store.mjs';
import { workerProviders } from './providers.mjs';

export const efforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
/** @param {any} value */
export function assignment(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw fail('Invalid phase assignment.');
  const provider = value.provider === '' || value.provider === undefined ? null : value.provider;
  if (provider !== null) choice(provider, ['manual', ...workerProviders], 'phase worker');
  return {
    provider,
    model: text(value.model ?? '', 'Phase model', 100),
    effort: choice(value.effort ?? 'medium', efforts, 'phase effort')
  };
}
export function projectContext(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw fail('Invalid project context.');
  return Object.fromEntries(
    ['goals', 'constraints', 'references'].map(key => [key, text(value[key] ?? '', `Project ${key}`, 12000)])
  );
}
export function validateDependencies(ticket, values, tickets) {
  if (
    !Array.isArray(values) ||
    values.length > 100 ||
    values.some(value => typeof value !== 'string') ||
    new Set(values).size !== values.length
  )
    throw fail('Choose up to 100 distinct prerequisite tickets.');
  const byId = new Map(tickets.map(item => [item.id, item]));
  for (const key of values) {
    const other = byId.get(key);
    if (
      !other ||
      other.id === ticket.id ||
      other.projectId !== ticket.projectId ||
      other.workspace !== ticket.workspace
    )
      throw fail('Dependencies must be other tickets in the same project.');
    const seen = new Set(),
      pending = [key];
    while (pending.length) {
      const current = pending.pop();
      if (current === ticket.id) throw fail('This dependency would create a cycle.');
      if (seen.has(current)) continue;
      seen.add(current);
      pending.push(...(byId.get(current)?.dependencies ?? []));
    }
  }
  return [...values];
}
// A prerequisite counts as met once the owner accepts it. Autopilot levels pass a
// wider test for dispatch only (lib/autonomy.mjs); acceptance always uses the default.
const accepted = other => other.status === 'done';
export function blockers(ticket, tickets, met = accepted) {
  const byId = new Map(tickets.map(item => [item.id, item]));
  const pending = [...(ticket.dependencies ?? [])],
    seen = new Set(),
    blocked = [];
  while (pending.length) {
    const key = pending.pop();
    if (seen.has(key)) continue;
    seen.add(key);
    const other = byId.get(key);
    if (!other || !met(other)) blocked.push(other ?? { id: key, title: 'Missing prerequisite' });
    if (other) pending.push(...(other.dependencies ?? []));
  }
  return blocked;
}
export function assertUnblocked(ticket, tickets, met = accepted) {
  const blocked = blockers(ticket, tickets, met);
  if (blocked.length)
    throw fail(`Waiting for accepted prerequisites: ${blocked.map(item => item.title).join(', ')}.`, 409);
}
