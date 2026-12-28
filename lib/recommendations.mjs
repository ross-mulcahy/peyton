import { capabilities, meteredProviders } from './providers.mjs';

// Advisory only: this policy never dispatches, spends, edits a plan, or grants tools.
export const routingPolicyVersion = 'phase-rules-v6';
const supportedEfforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
export function phaseRecommendation({
  ticket,
  project,
  phase,
  providers,
  connections,
  models = [],
  catalogError = false,
  runs = []
}) {
  const phaseText = phase.name.toLowerCase();
  const text = `${ticket.title}\n${ticket.requirements}\n${ticket.acceptance}`.toLowerCase();
  const textPhase = /research|scope|plan|draft|summari|classif|document|defin|feasibility|sourcing|margin/.test(
    phaseText
  );
  const needsTools =
    !textPhase && /build|implement|debug|test|verify|deploy|migrat|integrat/.test(phaseText + ' ' + text);
  const highRisk =
    !/summari|classif|format|capture|triage|answer matching/.test(phaseText) &&
    /authenticat|oauth|credential|security|encryption|payment|data migration|delete.*data|production/.test(
      text + ' ' + phaseText
    );
  const failures = runs.filter(
    r =>
      r.ticketId === ticket.id &&
      r.phaseId === phase.id &&
      r.revision === ticket.revision &&
      r.status === 'failed' &&
      !/capacity|rate.limit|sign.in|credential.*missing|permission|not available|unavailable|cancel/i.test(
        r.error || ''
      )
  ).length;
  const simple = /summari|classif|format|capture|triage|answer matching/.test(phaseText);
  const desiredEffort = highRisk || failures >= 2 ? 'high' : simple ? 'low' : 'medium';
  const reasons = [
    highRisk
      ? 'Sensitive or consequential work deserves additional scrutiny.'
      : simple
        ? 'Bounded text work is a candidate for low effort.'
        : 'Start at medium effort for planning, research, implementation, or verification.'
  ];
  if (failures >= 2)
    reasons.push(
      'Repeated failures warrant high-effort review; diagnose missing tools, credentials, or capacity before retrying.'
    );
  const base = {
    phaseId: phase.id,
    policyVersion: routingPolicyVersion,
    difficulty: desiredEffort === 'high' ? 'high' : simple ? 'low' : 'medium',
    confidence: 'heuristic',
    needsTools,
    reasons,
    warnings: [],
    selection: null
  };
  if (phase.status === 'completed')
    return { ...base, status: 'completed', reasons: ['Completed phase: keep its recorded assignment.'] };
  if (phase.assignment?.provider === 'manual')
    return {
      ...base,
      status: 'manual',
      reasons: ['Explicitly assigned to you. No AI recommendation overrides manual work.']
    };
  const eligible = provider => providers.includes(provider) && connections[provider]?.available;
  if (eligible('codex')) {
    const available = models.filter(
      m => typeof m.model === 'string' && m.efforts?.some(e => supportedEfforts.includes(e))
    );
    const assigned = phase.assignment?.provider ?? ticket.provider;
    const existing =
      assigned === 'codex' && phase.assignment?.model ? available.find(m => m.model === phase.assignment.model) : null;
    const comparable = runs.filter(
      r =>
        r.accepted === true &&
        r.provider === 'codex' &&
        r.type === 'execute' &&
        r.result?.outcome === 'completed' &&
        r.usage &&
        r.phaseName?.toLowerCase() === phaseText
    );
    // Quality first: the share of build attempts with this model that passed Peyton's checks, claim check and
    // independent review the first time (run.firstPass, from the learning ledger), then token use on accepted work.
    const attempts = runs.filter(
      r => r.provider === 'codex' && typeof r.firstPass === 'boolean' && r.phaseName?.toLowerCase() === phaseText
    );
    const candidates = available
      .map(m => {
        const samples = comparable.filter(r => r.model === m.model);
        const tried = attempts.filter(r => r.model === m.model);
        return {
          model: m,
          samples: samples.length,
          attempts: tried.length,
          passRate: tried.length >= 3 ? tried.filter(r => r.firstPass).length / tried.length : null,
          average:
            samples.reduce(
              (n, r) => n + (r.usage.uncachedInputTokens ?? r.usage.inputTokens) + r.usage.outputTokens,
              0
            ) / samples.length
        };
      })
      .filter(c => c.samples >= 3)
      .sort((a, b) => (b.passRate ?? 0) - (a.passRate ?? 0) || a.average - b.average);
    const measured = !highRisk && failures < 2 ? candidates[0] : null;
    const model = existing ?? measured?.model ?? available.find(m => m.isDefault);
    if (model) {
      const efforts = model.efforts.filter(e => supportedEfforts.includes(e));
      const effort = efforts.includes(desiredEffort)
        ? desiredEffort
        : efforts.find(e => supportedEfforts.indexOf(e) >= supportedEfforts.indexOf(desiredEffort));
      if (!effort)
        return {
          ...base,
          status: 'unavailable',
          warnings: ['The available model does not offer the recommended effort. Choose and review a manual override.']
        };
      base.selection = { provider: 'codex', model: model.model, effort };
      if (!existing && measured) {
        base.confidence = 'observed';
        base.reasons.push(
          measured.passRate === null
            ? `This model has ${measured.samples} completed runs in owner-accepted tickets for the same phase label, with the lowest observed mean token use among eligible models. This is limited evidence, not a quality guarantee.`
            : `This model passed Peyton's checks and review first time in ${Math.round(measured.passRate * 100)}% of ${measured.attempts} build attempts for the same phase label, the best among eligible models, and has ${measured.samples} completed runs in owner-accepted tickets (ties go to lower token use). This is limited evidence, not a quality guarantee.`
        );
      }
      base.reasons.push(
        'Codex uses your ChatGPT allowance without an additional API charge.',
        existing
          ? 'Retain the assigned model; it is present in the current catalog.'
          : measured
            ? 'Use measured accepted-work history; review this recommendation before applying it.'
            : 'Use the account default model from the current catalog; no unverified model ranking.'
      );
      if (needsTools)
        base.reasons.push('This phase may need local files or commands; the Codex adapter supports those tools.');
      base.warnings.push(
        'Subscription allowance still applies. Model quality and total token use are not guaranteed by this rule.'
      );
    } else
      base.warnings.push(
        catalogError
          ? 'Codex model catalog is unavailable. No model or effort was guessed.'
          : 'No compatible account-default Codex model is available.'
      );
  }
  const textProvider = meteredProviders.find(
    id => (!capabilities(id).localFiles || capabilities(id).toolLoop) && eligible(id)
  );
  if (!base.selection && textProvider && !needsTools && desiredEffort !== 'high') {
    base.selection = { provider: textProvider, model: connections[textProvider].model, effort: 'medium' };
    base.reasons.push('A connected, permitted worker can handle this phase with a text response.');
    base.warnings.push(
      'Paid API: current prices, ticket budget, fresh quote, and explicit approval are required. Codex effort does not apply.'
    );
  }
  if (/ui|browser|desktop/.test(text) && /test|verify/.test(phaseText))
    base.warnings.push(
      'UI verification needs an available UI test harness. Higher effort does not add computer-use tools to the worker.'
    );
  if (!base.selection && needsTools && project.path && !highRisk) {
    const coding = meteredProviders.find(id => capabilities(id).toolLoop && eligible(id));
    if (coding) {
      base.selection = { provider: coding, model: connections[coding].model, effort: 'none' };
      base.reasons.push('A permitted coding worker can edit a screened copy and run isolated tests.');
      base.warnings.push(
        'Paid coding requires edit access and a fresh estimate. Check that the project uses supported Node.js or Python tests.'
      );
    }
  }
  if (needsTools && !project.path)
    base.warnings.push(
      'Set a project folder before file editing. Applying a recommendation never grants edit permission.'
    );
  if (ticket.questions?.some(q => !q.answer))
    base.warnings.push(
      'Resolve the open questions before execution; more effort cannot supply missing user decisions.'
    );
  if (!base.selection)
    base.warnings.push(
      'No suitable allowed, connected worker could be recommended. Review Connections or choose a manual override.'
    );
  return { ...base, status: base.selection ? 'recommended' : 'unavailable' };
}

// Build the index once per recommendation request, scoped to this Space.
// A host note appended to a completed phase must not erase the build link.
export function acceptedEvidenceIndex(tickets, runs, workspace) {
  const accepted = new Map(
    tickets.filter(t => !t.deletedAt && t.workspace === workspace && t.status === 'done').map(t => [t.id, t])
  );
  const latest = new Map();
  const key = run => JSON.stringify([run.ticketId, run.revision, run.phaseId]);
  for (const run of runs)
    if (run.type === 'execute' && !run.deletedAt && accepted.has(run.ticketId)) latest.set(key(run), run.id);
  return run => {
    const ticket = accepted.get(run.ticketId);
    if (
      !ticket ||
      ticket.revision !== run.revision ||
      run.deletedAt ||
      run.type !== 'execute' ||
      run.status !== 'succeeded' ||
      run.result?.outcome !== 'completed' ||
      run.claimCheck?.passed === false ||
      latest.get(key(run)) !== run.id
    )
      return false;
    const phase = ticket.phases.find(p => p.id === run.phaseId && p.status === 'completed');
    if (!phase) return false;
    const receipt = ticket.reviews?.findLast(r => r.decision === 'accept' && r.revision === run.revision);
    if (receipt?.runIds && !receipt.runIds.includes(run.id)) return false;
    if (phase.evidenceRunId) return phase.evidenceRunId === run.id;
    // Legacy records contain only the exact summary and optional host notes.
    const summary = run.result.summary;
    return (
      !!summary && (phase.evidence === summary || (!!receipt?.runIds && phase.evidence?.startsWith(summary + '\n')))
    );
  };
}

export function acceptedRunEvidence(run, tickets, runs, workspace) {
  return acceptedEvidenceIndex(tickets, runs, workspace)(run);
}
