import { cp, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fail, now, id } from './store.mjs';
import { collectSource } from './source-repository.mjs';
import { createWorkspace, discardWorkspace } from './ticket-workspace.mjs';
import { ticketView } from './ticket-folder.mjs';
import { currentVerification, runVerification } from './verification.mjs';
import { planUnchanged } from './queue.mjs';
import { completionRecord } from './completion.mjs';
import { inspectQuality, qaPolicy } from './quality.mjs';
import { reviewUnresolved } from './ticket-state.mjs';

export const recoveryId = projectId => 'project-recovery:' + projectId;
export const lastRecovery = (store, projectId) => store.all('local_settings').find(r => r.id === recoveryId(projectId));

// An interruption with no edits does not supersede an earlier candidate.
// Require a continuous chain of identical Git snapshots on this revision.
export function lastChange(ticket, runs, sha) {
  for (const r of runs.slice().reverse()) {
    if (r.ticketId !== ticket.id || r.revision !== ticket.revision || r.type !== 'execute') continue;
    if (r.sourceCheckpoint?.sha !== sha || r.testIntegrity?.passed === false || r.failureKind) return;
    if (r.sourceCheckpoint.changed) return r;
    if (r.status !== 'cancelled' || r.activityLedger?.files?.length) return;
  }
}

// Link independently reproduced cases through actual overlap, never through
// ticket titles. A connected component gets one writer and one regression gate.
export function repairGroups(rows, links, copies) {
  const failed = rows.filter(r => r.status === 'failed' && r.reproduced && r.level < 3 && r.source !== 'Approved file');
  const groups = [],
    orphan = [];
  for (const row of failed) {
    const ids = links.filter(l => l.caseId === row.id).map(l => l.ticketId);
    if (!ids.length) {
      orphan.push(row);
      continue;
    }
    const paths = copies.filter(c => ids.includes(c.ticketId)).flatMap(c => c.files);
    const group = { rows: [row], ids: new Set(ids), paths: new Set(paths) };
    for (let i = groups.length - 1; i >= 0; i--) {
      const other = groups[i];
      if (!ids.some(x => other.ids.has(x)) && !paths.some(x => other.paths.has(x))) continue;
      groups.splice(i, 1);
      other.ids.forEach(x => group.ids.add(x));
      other.paths.forEach(x => group.paths.add(x));
      group.rows.push(...other.rows);
    }
    groups.push(group);
  }
  for (const row of orphan) {
    const related = row.suite ? groups.filter(g => g.rows.some(r => r.suite === row.suite)) : [];
    if (related.length === 1) related[0].rows.push(row);
    else groups.push({ rows: [row], ids: new Set(), paths: new Set() });
  }
  return groups.map(g => ({ rows: g.rows, ids: [...g.ids].sort(), paths: [...g.paths].sort() }));
}

function eligibleHold(t, j, p) {
  return (
    j?.status === 'paused' &&
    j.mode === 'continue' &&
    j.accessMode === 'inherit' &&
    !j.manualPause &&
    !j.pauseRequested &&
    !j.appConnectorOnly &&
    !t.executionBlocker &&
    !t.liveConfirmation &&
    !t.loopGuard &&
    !reviewUnresolved(t) &&
    !t.questions.some(q => !q.answer) &&
    t.status === 'ready' &&
    planUnchanged(j, t, p) &&
    !t.phases.some(a => a.checksPending || a.reviewPending)
  );
}
async function reconcile(app, p, tickets, base) {
  const { store } = app,
    records = [],
    release = [];
  for (const copy of base.copies) {
    const t = tickets.find(t => t.id === copy.ticketId),
      j = app.queue.current(t.id);
    const history = store.where('runs', 'ticketId', t.id);
    const view = ticketView(p, t),
      phase = t.phases.find(a => a.status !== 'completed');
    const check = await currentVerification(view, t, phase, history);
    const change = lastChange(t, history, copy.sha);
    const record = completionRecord(t, view, history, check);
    const connector = t.appConnector;
    const linked =
      connector?.status === 'passed' &&
      !!connector.grantId &&
      connector.revision === t.revision &&
      check?.appConnector?.grantId === connector.grantId &&
      check?.report?.checks?.some(c => c.kind === 'app-connector' && c.passed) &&
      check.phaseId === phase?.id;
    const budget =
      j?.budgetHeld &&
      change &&
      check &&
      [check.recoveryOf, check.postBuild?.buildRunId].includes(change.id) &&
      !connector;
    if (eligibleHold(t, j, p) && (linked || budget))
      release.push({ t, j, checkId: check.id, linked, record, changeId: change?.id });
    records.push({
      ticketId: t.id,
      revision: t.revision,
      checkId: check?.id,
      changeId: change?.id,
      manual: !!j?.manualPause,
      supported: record.criteria.filter(c => c.state === 'met').length,
      total: record.criteria.length,
      gaps: record.gaps
    });
  }
  return { records, release };
}

function scope(app, p) {
  const { store } = app;
  return JSON.stringify([
    store.get('projects', p.id),
    store.where('tickets', 'projectId', p.id),
    store.where('queue', 'projectId', p.id),
    qaPolicy(store, p)
  ]);
}
const acceptance =
  'The independent regression checks must pass on the corrected candidate. Preserve all earlier passing checks. No external actions.';

async function recover(app, p, signal) {
  const { store } = app;
  if (
    p.autonomy !== 'L4' ||
    !p.integration ||
    p.isolation !== 'ticket' ||
    p.folderAccess?.mode !== 'read-write' ||
    p.folderAccess.path !== p.path ||
    !p.testProfile?.enabled ||
    p.testProfile.browser?.url ||
    p.testProfile.ticketIds?.length ||
    !p.testProfile.sources.length
  )
    throw fail('Recovery needs L4, isolated copies, integration and a project-wide local test profile.', 409);
  if (
    store.all('local_settings').some(s => s.id.startsWith('autopilot:') && s.status === 'running') ||
    store.all('queue').some(j => ['queued', 'running'].includes(j.status))
  )
    throw fail('Wait for an idle mission and queue before recovery.', 409);
  const signature = scope(app, p),
    tickets = store.where('tickets', 'projectId', p.id).filter(t => !t.deletedAt);
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'peyton-recovery-'))),
    staged = [];
  let committed = false;
  try {
    const clean = join(temp, 'stable'),
      root = join(temp, 'probe'),
      output = join(temp, 'results');
    await mkdir(clean);
    const base = await app.sourceControl.recoveryBase(p, clean, signal);
    signal.throwIfAborted();
    const evidence = await reconcile(app, p, tickets, base);
    await cp(clean, root, { recursive: true });
    await mkdir(output);
    const { report } = await runVerification({
      ...app.verificationOptions,
      project: { ...p, path: root, signing: null, permissions: [] },
      workspace: app.dataDir,
      outputDirectory: output,
      onEvent: () => {},
      signal
    });
    signal.throwIfAborted();
    const hash = (await collectSource(root, app.dataDir)).hash;
    if (hash !== base.source) throw fail('The local check changed the baseline. No work was released.', 409);
    const qa = report.passed
      ? await inspectQuality(app, p, root, output, hash, report, signal, [], false, false, true)
      : null;
    const baseline = qaPolicy(store, p);
    const links = [
      ...(baseline?.links ?? []),
      ...tickets
        .filter(t => !t.recoveryGroup && t.status !== 'done')
        .flatMap(t => (t.qaDefect?.caseIds ?? []).map(caseId => ({ caseId, ticketId: t.id })))
    ];
    const groups = repairGroups(
      qa?.rows ?? [],
      links.filter(l => tickets.some(t => t.id === l.ticketId && t.status !== 'done' && !t.recoveryGroup)),
      base.copies
    );
    const protectedCases = qa?.rows.filter(r => r.status === 'passed' && r.level < 3).map(r => r.id) ?? [];
    const plans = [];
    for (const g of groups) {
      signal.throwIfAborted();
      const cases = g.rows.map(r => r.id).sort();
      const existing = tickets.find(
        t => t.status !== 'done' && t.recoveryGroup && t.qaDefect?.caseIds.some(x => cases.includes(x))
      );
      if (existing) {
        if (
          existing.recoveryGroup.main !== base.main ||
          cases.some(c => !existing.qaDefect.caseIds.includes(c)) ||
          existing.workCopy?.status !== 'active'
        )
          throw fail(
            'A related repair already exists on a different baseline or scope. Review it before dispatch.',
            409
          );
        plans.push({
          ticketId: existing.id,
          caseIds: existing.qaDefect.caseIds,
          members: existing.recoveryGroup.members,
          related: existing.recoveryGroup.related,
          reused: true
        });
        continue;
      }
      const key = id();
      const opts = { dataDir: app.dataDir, projectId: p.id, ticketId: key, folder: p.path };
      const workspace = await createWorkspace({ ...opts, source: clean });
      staged.push(opts);
      if ((await collectSource(workspace.path, app.dataDir)).hash !== hash)
        throw fail('Recovery copy changed before it was registered.', 409);
      const related = base.copies
        .filter(
          copy =>
            !g.ids.includes(copy.ticketId) &&
            !base.members.includes(copy.ticketId) &&
            copy.files.filter(f => g.paths.includes(f)).length >= 3
        )
        .map(copy => copy.ticketId);
      const details = g.rows.map(r => r.title + ' — ' + r.detail).join('\n');
      plans.push({
        ticketId: key,
        caseIds: cases,
        members: g.ids,
        related,
        title: (
          'Repair · ' +
          g.rows[0].title +
          (cases.length > 1 ? ' and ' + (cases.length - 1) + ' related checks' : '')
        ).slice(0, 200),
        requirements: (
          'Correct these independently reproduced failures in one isolated candidate. Preserve the existing passing behaviour. Use local tests only. Do not change permissions, contact external services or weaken tests.\n' +
          details +
          (g.paths.length ? '\nRelated changes touched ' + g.paths.slice(0, 15).join(', ') + '.' : '')
        ).slice(0, 12000),
        workCopy: { ...workspace, folder: p.path, status: 'active', mode: 'ticket' }
      });
    }
    signal.throwIfAborted();
    if (scope(app, p) !== signature) throw fail('Project records changed during recovery. Recheck the plan.', 409);
    const heads = (await app.sourceControl.action(p.id, { action: 'status' })).heads;
    if ((await collectSource(p.path, app.dataDir)).hash !== base.workspaceSource)
      throw fail('Project files changed during recovery.', 409);
    for (const copy of base.copies) {
      signal.throwIfAborted();
      const t = tickets.find(t => t.id === copy.ticketId);
      if ((await collectSource(t.workCopy.path, app.dataDir)).hash !== copy.source)
        throw fail('A working copy changed during recovery.', 409);
    }
    if (
      heads.main !== base.main ||
      heads.workspace !== base.workspace ||
      base.copies.some(c => heads['peyton/PT-' + c.ticketId] !== c.sha)
    )
      throw fail('Source checkpoints changed during recovery.', 409);
    for (const entry of evidence.release) {
      const { t } = entry;
      const check = await currentVerification(
        ticketView(p, t),
        t,
        t.phases.find(a => a.status !== 'completed'),
        store.where('runs', 'ticketId', t.id)
      );
      if (check?.id !== entry.checkId) throw fail('Candidate evidence changed. Run recovery again.', 409);
    }
    const result = store.atomic(() => {
      signal.throwIfAborted();
      if (scope(app, p) !== signature) throw fail('Project changed during recovery.', 409);
      for (const plan of plans.filter(g => !g.reused)) {
        const t = store.newTicket(
          p,
          {
            title: plan.title,
            requirements: plan.requirements,
            acceptance,
            priority: 'high',
            phases: ['Build', 'Automated verification']
          },
          plan.ticketId
        );
        store.put('tickets', {
          ...t,
          workCopy: plan.workCopy,
          dependencies: base.members,
          qaDefect: { key: 'recovery-' + plan.ticketId, caseIds: plan.caseIds, level: 2, baseline: hash },
          recoveryGroup: {
            main: base.main,
            members: plan.members,
            related: plan.related,
            protectedCases,
            seed: qa.replay.seed
          }
        });
      }
      const released = [];
      if (report.passed)
        for (const { t, j, checkId, linked, changeId, record } of evidence.release) {
          if (plans.some(g => g.members.includes(t.id)) || t.reconciled?.checkId === checkId) continue;
          const updated = {
            ...t,
            updatedAt: now(),
            reconciled: {
              checkId,
              changeId,
              revision: t.revision,
              phaseId: t.phases.find(a => a.status !== 'completed')?.id
            },
            completion: record
          };
          if (linked) updated.reconciled.grantId = t.appConnector.grantId;
          store.put('tickets', updated);
          store.put('queue', {
            ...j,
            appConnectorMission: null,
            budgetHeld: false,
            autopilotPaused: true,
            waitingOn: 'external',
            approval: null,
            reason: 'Current checks recovered. Ready for the next authorised mission.',
            updatedAt: now()
          });
          released.push(t.id);
        }
      return store.put('local_settings', {
        id: recoveryId(p.id),
        projectId: p.id,
        at: now(),
        base,
        records: evidence.records,
        released,
        passed: report.passed,
        failedCheck: report.checks.find(c => !c.passed)?.name,
        build: report.reservedBuild,
        candidateId: report.candidateId,
        targets: report.targets?.sha256,
        replay: qa?.replay,
        checks: qa?.rows.map(({ id, title, status, detail }) => ({ id, title, status, detail })) ?? [],
        uncovered: qa?.rows.filter(r => r.status === 'missing').map(r => r.id) ?? [],
        groups: plans.map(({ ticketId, caseIds, members, related, reused }) => ({
          related,
          ticketId,
          caseIds,
          members,
          reused: !!reused
        }))
      });
    });
    committed = true;
    return result;
  } finally {
    if (!committed) for (const opts of staged) await discardWorkspace({ ...opts, all: true });
    await rm(temp, { recursive: true, force: true });
  }
}

export function recoverProject(app, project) {
  return app.maintain(
    async () => {
      const controller = new AbortController();
      app.projectRecovery = { projectId: project.id, controller };
      try {
        return await recover(app, project, AbortSignal.any([controller.signal, AbortSignal.timeout(600000)]));
      } finally {
        app.projectRecovery = null;
      }
    },
    { resetConnector: false }
  );
}
