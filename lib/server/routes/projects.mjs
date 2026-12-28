import { checkAdoptionBoundary } from './adoption.mjs';
import { manageRelease } from '../../goal-release.mjs';
import { startGoal, revealGoal } from '../../goal-delivery.mjs';
import { setInboxPolicy } from '../../inbox-policy.mjs';
import { resolveSelected } from '../../decision-resolution.mjs';
import { inspectOverlap, revealCandidate } from '../../integration-group.mjs';
import { verifySelectedClips } from '../../desktop-recordings.mjs';
import { checkReplanInputs } from '../../replanning.mjs';
import { answerGroup, forgetPreference } from '../../decision-groups.mjs';
import { missionReadiness } from '../../mission-readiness.mjs';
import { qualityImage } from '../../quality.mjs';
import { checkIntegration, checkDelivery, checkProject } from '../../integration.mjs';
import { validateIsolation } from '../../ticket-folder.mjs';
import { validateAutonomy } from '../../autonomy.mjs';
import { documentationPlan } from '../../context7.mjs';
import { folderGrant } from '../../folder-access.mjs';
import { projectContext } from '../../planning.mjs';
import { grantPermission } from '../../project-permissions.mjs';
import { listIdentities, listUnusableIdentities, previewSigning, approveSigning } from '../../code-signing.mjs';
import { id, text, choice, now, fail } from '../../store.mjs';
import { testProfile } from '../../verification.mjs';
import { runMinutes } from '../../run-limits.mjs';
import { recoverProject, lastRecovery } from '../../project-recovery.mjs';
import { recordControl } from '../../outcome-autopilot.mjs';
import { NEXT } from './next.mjs';

// Projects, project permissions and project decisions.
// Returns NEXT when no route in this group matches.
export function createProjectsRoutes(app) {
  const { projectPath, store, hasActive } = app;
  return async function projectsRoutes(method, path, body) {
    if (method === 'POST' && path === '/api/goals/care') return app.goalCare.configure(body);
    if (method === 'POST' && path === '/api/goals') return startGoal(app, body);
    const release = path.match(/^\/api\/goals\/([a-z0-9-]+)\/release$/);
    if (method === 'POST' && release)
      return app.maintain(
        async () => {
          try {
            return await manageRelease(app, release[1], body);
          } catch (error) {
            throw fail(
              error.status === 409
                ? error.message
                : 'Hosted release action failed. Check the active version and local sign-in.',
              409
            );
          }
        },
        { resetConnector: false }
      );
    const deployment = path.match(/^\/api\/goals\/([a-z0-9-]+)\/deployment$/);
    if (method === 'POST' && deployment) {
      const workspace = choice(body.workspace, ['personal', 'work'], 'Space');
      const action = choice(body.action, ['start', 'stop'], 'deployment action');
      return action === 'start'
        ? app.deployments.deploy(deployment[1], workspace)
        : app.deployments.stop(deployment[1], workspace);
    }
    const preview = path.match(/^\/api\/goals\/([a-z0-9-]+)\/preview$/);
    if (method === 'POST' && preview) return app.preview.openGoal(preview[1], body);
    const reveal = path.match(/^\/api\/goals\/([a-z0-9-]+)\/reveal$/);
    if (method === 'POST' && reveal) return revealGoal(app, reveal[1], body.workspace);
    const policy = path.match(/^\/api\/projects\/([^/]+)\/inbox-policy$/);
    if (method === 'POST' && policy) return setInboxPolicy(app, store.get('projects', policy[1]), body);
    const recovery = path.match(/^\/api\/projects\/([a-z0-9-]+)\/recovery$/i);
    if (method === 'POST' && recovery) return recoverProject(app, store.get('projects', recovery[1]));
    const source = path.match(/^\/api\/projects\/([a-z0-9-]+)\/source-control$/i);
    if (source && (method === 'POST' || method === 'GET')) {
      const act = () =>
        app.sourceControl.action(source[1], method === 'GET' ? { action: 'status' } : body).catch(error => {
          throw error.status
            ? error
            : fail('Source control is unavailable. Check Git and the local history folder.', 409);
        });
      return method === 'GET' ? act() : app.maintain(act, { resetConnector: false });
    }
    const group = path.match(/^\/api\/projects\/([^/]+)\/decision-groups$/);
    if (method === 'POST' && group)
      return body.action === 'forget' ? forgetPreference(app, group[1], body) : answerGroup(app, group[1], body);
    const integration = path.match(/^\/api\/projects\/([^/]+)\/integration$/);
    if (method === 'POST' && integration && body.action === 'reveal-candidate')
      return app.maintain(() => revealCandidate(app, integration[1], body.key), { resetConnector: false });
    if (method === 'POST' && integration)
      return checkProject(app, store.get('projects', integration[1]), body.ticketIds);
    const qa = path.match(/^\/api\/projects\/([a-f0-9-]+)\/quality(?:\/(native|reference|preview|previous)\.png)?$/);
    if (qa) {
      const project = store.get('projects', qa[1]);
      if (method === 'GET' && qa[2]) return qualityImage(app, project, qa[2]);
      if (method === 'POST' && !qa[2]) {
        if (
          hasActive() ||
          app.queue.preferences().paused ||
          project.isolation !== 'ticket' ||
          project.folderAccess?.mode !== 'read-write' ||
          project.folderAccess.path !== project.path ||
          store.all('local_settings').some(s => s.id.startsWith('autopilot:') && s.status === 'running')
        )
          throw fail('QA needs an idle, unpaused workspace and a writable, isolated project.', 409);
        return app.maintain(() => checkIntegration(app, project, null, undefined, true), { resetConnector: false });
      }
    }
    const delivery = path.match(/^\/api\/projects\/([^/]+)\/delivery$/);
    if (method === 'POST' && delivery) return checkDelivery(app, store.get('projects', delivery[1]));
    const routine = path.match(/^\/api\/projects\/([^/]+)\/routines$/);
    if (method === 'POST' && routine) return app.routines.save(routine[1], body);
    const learning = path.match(/^\/api\/projects\/([^/]+)\/learning\/([a-f0-9]{24})$/);
    if (method === 'POST' && learning) return app.learningProposals.act(learning[1], learning[2], body);
    if (method === 'POST' && path === '/api/projects') {
      const path = await projectPath(body.path);
      checkAdoptionBoundary(store, path, body.workspace);
      const created = store.put('projects', {
        id: id(),
        name: text(body.name, 'Project name', 100, true),
        workspace: choice(body.workspace, ['work', 'personal'], 'workspace'),
        brief: text(body.brief ?? '', 'Project brief'),
        context: projectContext(body.context),
        decisions: [],
        path,
        folderAccess: folderGrant(null, path, body.folderAccess),
        testProfile: testProfile(body.testProfile),
        documentation: documentationPlan(body.documentation),
        autonomy: validateAutonomy(body.autonomy),
        runTimeLimitMinutes: runMinutes(body.runTimeLimitMinutes),
        ...(body.integration === true ? { integration: true } : {}),
        isolation: validateIsolation(body.isolation),
        createdAt: now(),
        updatedAt: now()
      });
      await app.sourceControl?.checkpoint(created, null, 'New project');
      return created;
    }
    // Ask Peyton: read the conversation, ask a question (one read-only AI call), or clear it.
    const chat = path.match(/^\/api\/projects\/([^/]+)\/chat(\/clear)?$/);
    if (chat && method === 'GET' && !chat[2]) return app.chatState(chat[1]);
    if (chat && method === 'POST') return chat[2] ? app.clearChat(chat[1]) : app.askPeyton(chat[1], body);
    let match = path.match(/^\/api\/projects\/([^/]+)$/);
    if (method === 'PATCH' && match) {
      const project = store.get('projects', match[1]);
      if (hasActive()) throw fail('Wait for the active run before editing project context.', 409);
      const updated = {
        ...project,
        name: text(body.name, 'Project name', 100, true),
        brief: text(body.brief ?? project.brief, 'Project brief'),
        context: projectContext(body.context ?? project.context),
        path: await projectPath(body.path ?? project.path),
        updatedAt: now()
      };
      updated.folderAccess = folderGrant(project, updated.path, body.folderAccess);
      updated.documentation =
        body.documentation === undefined ? (project.documentation ?? []) : documentationPlan(body.documentation);
      updated.autonomy = body.autonomy === undefined ? project.autonomy : validateAutonomy(body.autonomy);
      updated.runTimeLimitMinutes =
        body.runTimeLimitMinutes === undefined
          ? (project.runTimeLimitMinutes ?? null)
          : runMinutes(body.runTimeLimitMinutes);
      if (body.integration === true) updated.integration = true;
      else if (body.integration === false) delete updated.integration;
      updated.isolation =
        body.isolation === undefined ? (project.isolation ?? 'shared') : validateIsolation(body.isolation);
      if (project.adoption && (updated.path !== project.path || updated.isolation !== 'ticket'))
        throw fail(
          'An adopted project keeps its original folder and separate ticket copies. Inspect another folder as a new project.',
          409
        );
      if (updated.path !== project.path) checkAdoptionBoundary(store, updated.path, project.workspace);
      updated.testProfile = body.testProfile === undefined ? project.testProfile : testProfile(body.testProfile);
      if (body.expectedUpdatedAt && body.expectedUpdatedAt !== (project.updatedAt ?? project.createdAt))
        throw fail('Project context changed. Reload before saving.', 409);
      if (hasActive()) throw fail('Wait for the active run before editing project context.', 409);
      if (JSON.stringify(store.get('projects', project.id)) !== JSON.stringify(project))
        throw fail('Project context changed. Reload before saving.', 409);
      return store.put('projects', updated);
    }
    const permissionMatch = path.match(/^\/api\/projects\/([^/]+)\/permissions(?:\/([^/]+))?$/);
    if (method === 'POST' && permissionMatch) {
      if (app.maintenance) throw fail('Wait for the workspace operation before changing project permissions.', 409);
      if (permissionMatch[2] && hasActive()) throw fail('Finish active work before revoking project permissions.', 409);
      const project = store.get('projects', permissionMatch[1]);
      if (body.expectedUpdatedAt !== project.updatedAt)
        throw fail('Project changed. Reopen Project context before approving permissions.', 409);
      const permissions = [...(project.permissions ?? [])];
      if (permissionMatch[2]) {
        const grant = permissions.find(g => g.id === permissionMatch[2]);
        if (!grant || grant.status !== 'approved') throw fail('This permission is no longer active.', 409);
        if (body.action !== 'revoke')
          throw fail('Only revocation is supported for an existing permission. Approve a new entry to broaden it.');
        grant.status = 'revoked';
        grant.revokedAt = now();
        app.appChecks?.manager.revoke(project.id, grant.id);
      } else permissions.push(grantPermission(project, body));
      return store.atomic(() => {
        const updated = store.put('projects', { ...project, permissions, updatedAt: now() });
        app.queue.onPermissionAdded(project, updated);
        return updated;
      });
    }
    // Code signing after checks: list identities, preview, approve or revoke.
    const signingExec = app.verificationOptions?.signingExec;
    if (method === 'GET' && path === '/api/signing/identities')
      return {
        identities: await listIdentities({ exec: signingExec }),
        unusable: await listUnusableIdentities({ exec: signingExec })
      };
    const signingMatch = path.match(/^\/api\/projects\/([^/]+)\/signing$/);
    if (method === 'POST' && signingMatch) {
      const action = choice(body.action, ['preview', 'approve', 'revoke'], 'signing action');
      const project = store.get('projects', signingMatch[1]);
      if (action === 'preview') return previewSigning(project, body, { exec: signingExec });
      if (hasActive() || app.maintenance) throw fail('Finish active work before changing code signing.', 409);
      if (body.expectedUpdatedAt !== project.updatedAt)
        throw fail('Project changed. Reopen Edit project before changing code signing.', 409);
      if (action === 'revoke') {
        app.appChecks?.manager.revoke(project.id);
        if (project.signing?.status !== 'approved') throw fail('Code signing is not approved for this project.', 409);
        return store.put('projects', {
          ...project,
          signing: { ...project.signing, status: 'revoked', revokedAt: now() },
          updatedAt: now()
        });
      }
      const signing = await approveSigning(project, body, { exec: signingExec });
      if (store.get('projects', project.id).updatedAt !== project.updatedAt)
        throw fail('Project changed. Reopen Edit project before changing code signing.', 409);
      return store.put('projects', { ...project, signing, updatedAt: now() });
    }
    const autopilotMatch = path.match(/^\/api\/projects\/([^/]+)\/autopilot$/);
    if (method === 'GET' && autopilotMatch)
      return {
        ...missionReadiness(app, store.get('projects', autopilotMatch[1])),
        recoveryReport: lastRecovery(store, autopilotMatch[1]),
        recovering: app.projectRecovery?.projectId === autopilotMatch[1]
      };
    if (method === 'POST' && autopilotMatch) {
      const action = choice(body.action, ['start', 'stop', 'disarm', 'resolve'], 'autopilot action');
      if (action === 'disarm') return app.autopilot.disarm(autopilotMatch[1]);
      if (action === 'stop') return app.autopilot.stop(autopilotMatch[1]);
      if (body.plan) {
        const p = store.get('projects', autopilotMatch[1]);
        // Compare the exact preview, including evidence and testing grant versions.
        const { plan } = missionReadiness(app, p);
        if (JSON.stringify(plan) !== JSON.stringify(body.plan))
          throw fail('The plan changed. Review it before starting.', 409);
      }
      if (action === 'resolve') {
        if (
          !Array.isArray(body.selection) ||
          !body.selection.length ||
          body.selection.length > 20 ||
          body.localRepair ||
          body.modelRepair ||
          body.heldDraft ||
          body.reviewBuild ||
          body.evidenceTicketId
        )
          throw fail('Use a decision pass on its own with 1–20 selected tickets.');
        const project = store.get('projects', autopilotMatch[1]);
        const clips = await verifySelectedClips(app, project, body.selection);
        return resolveSelected(app, project.id, { selection: body.selection, plan: body.plan }, clips);
      }
      const overlap = await inspectOverlap(app, store.get('projects', autopilotMatch[1]), body.selection);
      const project = store.get('projects', autopilotMatch[1]);
      const reviewedClips = await verifySelectedClips(app, project, body.selection);
      if (project.autonomy === 'L4' && !body.selection && !body.recoveryKey && !body.evidenceTicketId) {
        for (const row of missionReadiness(app, project).rows) {
          if (!row.preflightOnly || !row.recordings?.length) continue;
          try {
            const clips = await verifySelectedClips(app, project, [row]);
            if (clips.has(row.ticketId)) reviewedClips.set(row.ticketId, clips.get(row.ticketId));
          } catch {
            // Missing or stale recordings hold only this ticket. Never infer a pass.
          }
        }
      }
      const checkedReplans = await checkReplanInputs(app, store.get('projects', autopilotMatch[1]), body.selection);
      const mission = app.autopilot.start(autopilotMatch[1], {
        continueFrom: body.continueFrom,
        recoveryKey: body.recoveryKey,
        overlap,
        reviewedClips,
        checkedReplans,
        localRepair: body.localRepair === true,
        modelRepair: body.modelRepair === true,
        heldDraft: body.heldDraft,
        reviewBuild: body.reviewBuild === true,
        selection: body.selection,
        evidenceTicketId: body.evidenceTicketId,
        queueVersion: body.queueVersion,
        plan: body.plan,
        localWorkers: body.localWorkers === true,
        reviewCopy: body.reviewCopy === true,
        offlineRecovery: body.offlineRecovery === true,
        subscriptionOnly: body.subscriptionOnly === true,
        maxMinutes: body.maxMinutes,
        ticketTokens: body.ticketTokens,
        maxTokens: body.maxTokens
      });
      recordControl(store, mission.projectId, 'mission');
      return mission;
    }
    const decisionMatch = path.match(/^\/api\/projects\/([^/]+)\/decisions$/);
    if (method === 'POST' && decisionMatch) {
      if (hasActive()) throw fail('Finish the active run before recording project decisions.', 409);
      const project = store.get('projects', decisionMatch[1]);
      const decisions = project.decisions ?? [];
      if (decisions.length >= 100) throw fail('This project has reached its limit of 100 decisions.');
      const supersedes = body.supersedes || null;
      if (
        supersedes &&
        (!decisions.some(item => item.id === supersedes) || decisions.some(item => item.supersedes === supersedes))
      )
        throw fail('Choose a current decision to replace.');
      return store.put('projects', {
        ...project,
        decisions: [
          ...decisions,
          {
            id: id(),
            text: text(body.text, 'Project decision', 4000, true),
            rationale: text(body.rationale ?? '', 'Rationale', 4000),
            supersedes,
            createdAt: now()
          }
        ],
        updatedAt: now()
      });
    }
    return NEXT;
  };
}
