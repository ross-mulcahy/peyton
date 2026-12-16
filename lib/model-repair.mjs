import { buildPreview, previewInputs } from './integration-readiness.mjs';
import { planSections } from './section-repair.mjs';
import { heldTests, replayHeld, checkHeld, correction } from './held-draft.mjs';
import { mkdtemp, mkdir, rm, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { normalizedUsage } from './ai-usage.mjs';
import { collectRegions, digest, replayDraft, safePayload, saveDraft, validateDraft } from './conflict-draft.mjs';
import { acceptedRoots, readText, resolveChanges } from './conflict-resolution.mjs';
import { inputsFor } from './integration-group.mjs';
import { compose } from './integration.mjs';
import { scanFolder } from './ticket-workspace.mjs';
import { id } from './store.mjs';
import { applyLinks, planFunctions, verifyFunctions } from './function-repair.mjs';
import { planBodies, bindBodies, verifyBodies } from './whole-repair.mjs';
import { planExpectations, attachExpectations, testMessages, verifyExpectations } from './repair-expectations.mjs';
import { planDependencies } from './dependency-repair.mjs';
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
  const local = state.conflictRepair.localOnly === true;
  const target = local ? null : assignment(app, current, tickets);
  if (!local && !target) return null;
  const entries = await inputsFor(app, current, tickets);
  const files = await scanFolder(project.path);
  const key = fingerprint([current, files, entries.map(({ ticket, changes }) => [ticket, changes])]);
  return { entries, files, key, target };
}

// A proposal has no file, execution or approval authority. Model output is
// used solely as data for a second, deterministic composition pass.
export async function proposeRepair(app, project, state, signal, isCurrent, remainingTokens) {
  const receipt = { calls: 0, tokens: 0, localOnly: state.conflictRepair?.localOnly === true };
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
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'peyton-repair-')));
  try {
    const before = await snapshot(app, project, state);
    if (!before)
      return end(
        receipt.localOnly
          ? 'Select active isolated copies with current folder access.'
          : 'Use active copies with a shared, allowed subscription assignment.',
        'skipped'
      );
    const { target, entries, files } = before;
    let collector = collectRegions();
    const roots = acceptedRoots(app, project);
    let resolution = await resolveChanges(project, entries, files, roots, signal, collector.capture);
    const { report } = resolution;
    if (!report.blocked) return end('No unresolved sections need repair.', 'skipped');
    let requests = collector.plan(report, entries);
    if (!requests) return end('The conflicts exceed the supported scope. Inspect the comparison.', 'skipped');
    const keyed = requests.some(f => f.hazards.includes('key'));
    const dependencies = keyed
      ? await planDependencies(collector.parts, requests, entries, project, temp, signal, readText)
      : null;
    if (keyed && !dependencies) return end('Could not isolate a new identity and all its references safely.');
    if (dependencies) {
      const again = collectRegions();
      collector = again;
      const second = await resolveChanges(project, entries, files, roots, signal, again.capture, dependencies);
      const oldCount = requests.reduce((n, f) => n + f.slots.length, 0);
      resolution = second;
      requests = second.report.blocked ? again.plan(second.report, entries, dependencies) : [];
      if (!requests || requests.some(f => f.hazards.includes('key')))
        return end('References could not be reconciled safely.');
      const remaining = requests.reduce((n, f) => n + f.slots.length, 0);
      if (remaining >= oldCount) return end('Renumbering did not reduce the disputed sections.');
      const confirmed = await snapshot(app, project, state);
      if (stopped() || confirmed?.key !== before.key) return end('Dependency inputs changed.');
      Object.assign(receipt, {
        dependency: {
          from: dependencies.from,
          to: dependencies.to,
          ticketId: dependencies.ticketId,
          files: dependencies.files.map(({ path, lines }) => ({ path, lines })),
          oldCount,
          remaining
        }
      });
    }
    let expectations;
    try {
      expectations = await planExpectations(
        requests,
        collector.parts,
        entries,
        project,
        files,
        resolution,
        temp,
        signal
      );
      if (expectations.length) {
        if (stopped() || before.key !== (await snapshot(app, project, state))?.key)
          return end('Test inputs changed. Compare the selected copies again.');
        Object.assign(receipt, { expectations: expectations.map(p => p.summary) });
        const blocked = expectations.find(p => p.summary.blocked);
        if (blocked) return end(testMessages[blocked.summary.blocked]);
      }
    } catch {
      return end('Could not verify the companion tests. Review their changes before repair.');
    }
    const repairs = expectations.filter(p => p.fixed.length);
    let links;
    try {
      links = await planFunctions(requests, collector.parts, temp, signal);
    } catch {
      return end('Could not verify the linked functions or step sequence. Review the comparison.');
    }
    const sections = await planSections(requests, collector.parts, temp, signal);
    if (sections.length)
      Object.assign(receipt, { sections: sections.map(p => ({ path: p.path, rules: p.fixed.map(e => e.rule) })) });
    requests = requests.filter(f => f.slots.length);
    if (links.length || sections.length) {
      const confirmed = await snapshot(app, project, state);
      if (stopped() || before.key !== confirmed?.key) return end('Function inputs changed.');
      Object.assign(receipt, {
        functions: links.map(f => ({
          path: f.path,
          name: f.name,
          caller: f.owner,
          resolved: f.fixed.length,
          ...(f.receiver ? { receiver: f.receiver.newName + '.' + f.receiver.field } : {}),
          ...(f.steps
            ? { steps: { from: f.steps.start, to: f.steps.first, count: f.steps.count - f.steps.first } }
            : {})
        }))
      });
    }
    const local = [...links, ...repairs, ...sections];
    const held = state.conflictRepair.held;
    const tests = expectations.map(p => ({ path: p.summary.path, sha256: p.sha256 }));
    const current = async () => !stopped() && before.key === (await snapshot(app, project, state))?.key;
    const finishDraft = async (source, result) => {
      if (!held?.reviewBuild) return result;
      const preview = await buildPreview({
        dataDir: app.dataDir,
        project,
        source,
        temp,
        inputs: previewInputs(project, entries, files),
        current,
        signal
      });
      if (!(await current())) return end('Desktop check stopped or inputs changed. No preview published.');
      return {
        ...result,
        preview,
        message: preview.ready
          ? 'Desktop build ready for offline review. Replay the demo and review the remaining holds.'
          : 'Desktop review stopped at ' + preview.step + '. The draft remains held.'
      };
    };
    let baseline, change, checks, heldChecks;
    const compared = dependencies || local.length || expectations.length;
    Object.assign(receipt, { files: requests.map(f => ({ path: f.path, sections: f.slots.length })) });
    let proposed = [],
      bodies = [];
    if (requests.length || held) {
      if (receipt.localOnly && !held)
        return end(
          compared
            ? 'Local comparison finished. Other sections still need review.'
            : 'No supported local repair. No model requested.',
          compared ? 'blocked' : 'skipped'
        );
      const criteria = entries.map(({ ticket }) => ({
        id: ticket.id,
        title: ticket.title,
        acceptance: ticket.acceptance
      }));
      bodies = await planBodies(requests, collector.parts, local, criteria, temp, signal);
      attachExpectations(requests, expectations);
      if (bodies.length)
        Object.assign(receipt, {
          bodies: bodies.map(({ path, name, body }) => ({ path, name, sections: body.wholeFunction.sections })),
          replacements: requests.reduce((n, f) => n + f.slots.length, 0)
        });
      let scope = requests;
      if (held) {
        checks = heldTests(project, state.ticketIds);
        if (!checks || !(await current())) return end('The selected checks or copies changed.');
        try {
          baseline = await replayHeld(app.dataDir, held, project, entries, roots, temp, signal, dependencies, tests);
          const result = await checkHeld(baseline.root, checks, join(temp, 'before'), signal, expectations, current);
          heldChecks = { before: result.summary };
          Object.assign(receipt, {
            heldChecks,
            draft: held.draft,
            draftRunId: held.runId,
            fingerprint: held.fingerprint
          });
          change = correction(baseline.saved, result.issue, requests, bodies);
          if (result.summary.passed)
            return await finishDraft(
              baseline.root,
              end('The saved draft passed the offline checks. Holds remain in place.', 'draft')
            );
          if (receipt.localOnly || !change)
            return end('The saved draft did not pass. Review the offline checks.', 'draft');
          scope = [change.file];
          Object.assign(receipt, {
            correction: { path: change.plan.path, name: change.plan.name, reason: result.issue.failedCheck.kind }
          });
        } catch {
          return end('Could not reproduce or safely check this draft. Compare the selected copies again.');
        }
      }
      const prompt = repairPrompt(criteria, scope);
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
        calls: 1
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
      const directory = join(temp, 'worker');
      await mkdir(directory);
      const raw = await worker.run({
        run,
        prompt,
        directory,
        artifactDir: join(directory, 'output'),
        signal: held ? AbortSignal.any([signal, AbortSignal.timeout(300000)]) : signal,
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
      proposed = validateDraft(scope, raw);
      if (!proposed) return end('The model did not return one valid replacement per disputed section.');
    }
    try {
      bindBodies(proposed, change ? [change.plan] : bodies);
      if (change) {
        const replacement = proposed[0].edits[0].code;
        if (replacement === change.edit.code) return end('The proposed function was unchanged.');
        change.edit.code = replacement;
        proposed = baseline.saved.files;
      }
    } catch (error) {
      return end(
        error.message === 'Control changed'
          ? 'A protected control line changed in a function body. No draft saved.'
          : 'A function body copied an input, changed declarations or exceeded its limit. No draft saved.'
      );
    }
    const fresh = await snapshot(app, project, state);
    if (stopped() || before.key !== fresh?.key) return end('Inputs changed during repair. Start a new comparison.');
    if (!change) applyLinks(proposed, local);
    const draft = replayDraft({ files: proposed, dependencies });
    const root = join(temp, 'candidate');
    await mkdir(root);
    let candidate;
    try {
      candidate = await compose(project, fresh.entries, root, {
        roots: acceptedRoots(app, project),
        signal,
        dependencies,
        repair: draft.repair
      });
      await verifyFunctions(root, links, temp, signal);
      await verifyBodies(root, proposed, bodies, temp, signal);
      const failure = await verifyExpectations(root, expectations, temp, signal);
      if (failure) return end(testMessages[failure]);
    } catch (error) {
      if (error.message === 'Function boundary changed')
        return end('A proposal changed a function boundary. No draft saved.');
      if (error.message?.endsWith('Repaired references changed.'))
        return end('A fixture reference changed during composition. No draft saved.');
      if (['Missing path', 'Missing calls', 'Call labels changed', 'Missing function'].includes(error.message))
        return end('The Swift helper, argument labels or evidence paths failed verification.');
      if (error.message === 'Changed step sequence')
        return end('A step or its continuation changed during verification.');
      if (error.message === 'Call changed')
        return end('The reconstructed Python function and its caller failed verification.');
      return end('The proposed edits failed syntax, identity or composition checks.');
    }
    if (change) {
      if (!draft.complete()) return end('The correction could not be fully replayed.');
      const result = await checkHeld(root, checks, join(temp, 'after'), signal, expectations, current);
      heldChecks.after = result.summary;
      if (!result.summary.passed || result.summary.count !== heldChecks.before.count) {
        result.summary.passed = false;
        return end('The correction failed or the test count changed. Original draft retained.');
      }
    }
    const latest = await snapshot(app, project, state);
    if (stopped() || latest?.key !== before.key || !draft.complete())
      return end('The comparison changed. Draft discarded.');
    const key = await saveDraft(app.dataDir, {
      projectId: project.id,
      runId: state.runId,
      fingerprint: candidate,
      dependencies,
      ...(expectations.length ? { tests } : {}),
      files: proposed
    });
    return await finishDraft(root, {
      ...end(
        change
          ? 'The corrected draft passed the same offline checks. Review the remaining holds.'
          : expectations.some(p => p.summary.findings.length)
            ? 'Draft prepared. Review the differing test expectations before accepting any changes.'
            : 'Draft prepared on disposable copies. Approval and project changes remain separate.',
        'draft'
      ),
      ...(change ? { draftRunId: state.runId } : {}),
      fingerprint: candidate,
      draft: key
    });
  } catch {
    return end('The comparison or provider was unavailable. No automatic retry.');
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
