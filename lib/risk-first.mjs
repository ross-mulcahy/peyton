import { firstShellWord } from './claim-check.mjs';
const probeCommand = text => {
  const command = String(text).trim();
  const wrapper = /^(?:\S*\/)?(?:ba|z|da)?sh\s+-l?c\s+([\s\S]*)$/.exec(command);
  return wrapper ? firstShellWord(wrapper[1].trim()) : command;
};

export const riskProbeSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['status', 'evidence', 'command', 'exitCode'],
  properties: {
    status: { type: 'string', enum: ['passed', 'failed', 'unavailable'] },
    evidence: { type: 'string', maxLength: 4000 },
    command: { type: 'string', maxLength: 2000 },
    exitCode: { anyOf: [{ type: 'integer' }, { type: 'null' }] }
  }
};
export const needsRiskProbe = (ticket, phase, allowEdits) =>
  Boolean(
    allowEdits &&
    ticket?.riskFirst?.trim() &&
    phase &&
    !/^(?:automated |local )?(?:verify|verification|tests?|testing|qa)$/i.test(phase.name)
  );
export function riskFirstInstructions(ticket) {
  if (!ticket?.riskFirst?.trim()) return '';
  return (
    '\nRISK FIRST: Before implementation, test this assumption with the smallest available probe, within five minutes and the existing run budget: ' +
    ticket.riskFirst +
    '\nUse only current tools and approved access. Run the probe before editing implementation files. Return riskProbe {status: passed|failed|unavailable, evidence, command, exitCode}. This is your reported conclusion; Peyton records whether the command ran before edits. Continue only on passed. On failed or unavailable leave the phase pending, preserve the observation and report a Peyton-owned technical blocker; ask the owner only for a genuine product choice or additional scope. Never invent missing permission or claim unavailable tools worked.\n'
  );
}
export function validateRiskProbe(result, activity) {
  const probe = result.riskProbe;
  if (
    !probe ||
    !['passed', 'failed', 'unavailable'].includes(probe.status) ||
    typeof probe.evidence !== 'string' ||
    !probe.evidence.trim() ||
    probe.evidence.length > 4000 ||
    typeof probe.command !== 'string' ||
    probe.command.length > 2000 ||
    !(probe.exitCode === null || Number.isSafeInteger(probe.exitCode))
  )
    return { passed: false, reason: 'The required risk probe was not reported with valid evidence.' };
  const observed =
    probe.command &&
    activity.some(
      c => c.beforeEdit && probeCommand(c.command) === probeCommand(probe.command) && c.exitCode === probe.exitCode
    );
  if (result.outcome === 'completed' && (probe.status !== 'passed' || !observed || probe.exitCode !== 0))
    return { passed: false, reason: 'Completion needs a passing risk probe observed before implementation edits.' };
  return {
    passed: true,
    observed: Boolean(observed),
    reported: probe,
    limitation:
      'The command timing is observed; the interpretation is worker-reported and still needs independent review.'
  };
}
