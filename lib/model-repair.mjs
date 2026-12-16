import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { normalizedUsage } from './ai-usage.mjs';
import { collectRegions, digest, replayDraft, safePayload, saveDraft, validateDraft } from './conflict-draft.mjs';
import { acceptedRoots, resolveChanges } from './conflict-resolution.mjs';
import { inputsFor } from './integration-group.mjs';
import { compose } from './integration.mjs';
import { scanFolder } from './ticket-workspace.mjs';
import { id } from './store.mjs';
import { repairPrompt } from './repair-contract.mjs';

const fingerprint = value => digest(JSON.stringify(value));
function assignment(app, project, tickets) {
  const assignments = tickets.map(t => t.phases[0]?.assignment);
  const first = assignments[0];
  if (
    !first ||
    !first.provider ||
    !app.allowedProviders(project.workspace).includes(first.provider) ||
    assignments.some(a => a?.provider !== first.provider || a.model !== first.model || a.effort !== first.effort)
  )
    return null;
  const worker = app.providers.get(first.provider);
  if (worker.billing !== 'subscription' || !worker.reasoningEffort || !worker.commandLog || !worker.localFiles)
    return null;
  return { worker, provider: first.provider, model: first.model, effort: first.effort };
}

async function snapshot(app, project, state) {
  const current = app.store.get('projects', project.id);
  const tickets = state.ticketIds.map(i => app.store.get('tickets', i));
  if (
    current.updatedAt !== project.updatedAt ||
    current.path !== project.path ||
    project.isolation !== 'ticket' ||
    current.autonomy !== 'L4' ||
    project.folderAccess?.mode !== 'read-write' ||
    project.folderAccess.path !== project.path ||
    tickets.some(
      t =>
        t.projectId !== project.id ||
        t.workspace !== project.workspace ||
        t.deletedAt ||
        t.status === 'done' ||
        t.workCopy?.status !== 'active' ||
        t.appConnector ||
        t.liveConfirmation ||
        t.loopGuard ||
        app.queue.current(t.id)?.manualPause
    )
  )
    return null;
  const target = assignment(app, current, tickets);
  if (!target) return null;
  const entries = await inputsFor(app, current, tickets);
  const files = await scanFolder(project.path);
  const key = fingerprint([current, files, entries.map(({ ticket, changes }) => [ticket, changes])]);
  return { entries, files, key, target };
}

// A proposal has no file, execution or approval authority. Model output is
// used solely as data for a second, deterministic composition pass.
export async function proposeRepair(app, project, state, signal, isCurrent, remainingTokens) {
  const receipt = { calls: 0, tokens: 0 };
  const end = (message, status = 'blocked') => ({ ...receipt, status, message });
  if (
    state.level !== 'L4' ||
    !state.scoped ||
    state.ticketIds.length < 2 ||
    state.ticketIds.length > 20 ||
    state.conflictRepair?.status !== 'requested' ||
    !isCurrent()
  )
    return end('No current scoped request.', 'skipped');
  const stopped = () => signal.aborted || app.closing || app.queue.preferences().paused || !isCurrent();
  const temp = await mkdtemp(join(tmpdir(), 'peyton-repair-'));
  try {
    const before = await snapshot(app, project, state);
    if (!before) return end('Use active copies with a shared, allowed subscription assignment.', 'skipped');
    const { target, entries, files } = before;
    const collector = collectRegions();
    const roots = acceptedRoots(app, project);
    const { report } = await resolveChanges(project, entries, files, roots, signal, collector.capture);
    if (!report.blocked) return end('No unresolved sections need a model.', 'skipped');
    const requests = collector.plan(report, entries);
    if (!requests) return end('The conflicts exceed the supported scope. Inspect the comparison.', 'skipped');
    const criteria = entries.map(({ ticket }) => ({
      id: ticket.id,
      title: ticket.title,
      acceptance: ticket.acceptance
    }));
    const prompt = repairPrompt(criteria, requests);
    if (!safePayload(prompt) || remainingTokens < Buffer.byteLength(prompt) + 16384)
      return end('The comparison exceeds the safe input or mission allowance.', 'skipped');
    const confirmed = await snapshot(app, project, state);
    if (stopped() || before.key !== confirmed?.key) return end('Repair cancelled or selection changed.');
    const { worker, provider, model, effort } = target;
    Object.assign(receipt, {
      provider,
      model,
      effort,
      promptSha256: digest(prompt),
      calls: 1,
      files: requests.map(f => ({ path: f.path, sections: f.slots.length }))
    });
    const run = {
      id: id(),
      type: 'conflict-repair',
      provider,
      model,
      effort,
      allowEdits: false,
      benchmarkTextOnly: true
    };
    let toolUsed = false;
    const raw = await worker.run({
      run,
      prompt,
      directory: temp,
      artifactDir: join(temp, 'output'),
      signal,
      images: [],
      credentials: null,
      onEvent: event => {
        const usage = normalizedUsage(event.usage);
        if (usage) receipt.tokens = usage.inputTokens + usage.outputTokens;
        if (['command_execution', 'mcp_tool_call', 'web_search', 'file_change'].includes(event.type)) toolUsed = true;
      }
    });
    if (stopped() || toolUsed || !receipt.tokens || receipt.tokens >= remainingTokens)
      return end('Repair stopped, exceeded its allowance or lacked verifiable usage.');
    if (raw?.status === 'blocked') return end('Both intentions could not be preserved within the disputed sections.');
    const proposed = validateDraft(requests, raw);
    if (!proposed) return end('The model did not return one valid replacement per disputed section.');
    const fresh = await snapshot(app, project, state);
    if (stopped() || before.key !== fresh?.key) return end('Inputs changed during repair. Start a new comparison.');
    const draft = replayDraft(proposed);
    const root = join(temp, 'candidate');
    await mkdir(root);
    let candidate;
    try {
      candidate = await compose(project, fresh.entries, root, {
        roots: acceptedRoots(app, project),
        signal,
        repair: draft.repair
      });
    } catch {
      return end('The proposed edits failed syntax, identity or composition checks.');
    }
    const latest = await snapshot(app, project, state);
    if (stopped() || latest?.key !== before.key || !draft.complete())
      return end('The comparison changed. Draft discarded.');
    const key = await saveDraft(app.dataDir, {
      projectId: project.id,
      runId: state.runId,
      fingerprint: candidate,
      files: proposed
    });
    return {
      ...end('Draft prepared on disposable copies. Approval and project changes remain separate.', 'draft'),
      fingerprint: candidate,
      draft: key
    };
  } catch {
    return end('The comparison or provider was unavailable. No automatic retry.');
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
