import { managerCard, managerStatus } from './delivery-manager.js';
import { createGoalBuild } from './goal-build.js';
import { homeBlockers } from './blocker-guidance.js';
import { evidencePanel } from './evidence-panel.js';
import {
  resolutionSummary,
  recordingsReady,
  groupDialog,
  homeDecisions,
  decisionCard,
  preferenceList,
  replanMarkup
} from './mission-insights.js';
import { missionForm } from './autonomy.js';
import { projectDelivery, dependencyActions } from './project-delivery.js';
import { html } from './html.js';
import { delivery, consequence } from './delivery.js';
import { pageHeading } from './workspace-views.js';
import { checkScreenshotGroups } from './check-screenshots.js';
import { knowledge, routines } from './project-library.js';

const action = (key, id, label) =>
  html`<button class="button" type="button" data-action="${key}" data-id="${id}">${label}</button>`;
const date = at =>
  new Date(at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

export function createHome({ state, api, refresh, notify, openDialog, modal, renderApp }) {
  const goals = createGoalBuild({ state, api, refresh, notify, openDialog, modal });
  const marker = () => 'peyton-briefing-' + state.workspace;
  const first = new Date(Date.now() - 86400000).toISOString();
  let renderedAt;
  function compact(items, render, label) {
    return html`${items.slice(0, 2).map(render)}${items.length > 2 && html`<details><summary>${items.length - 2} more ${items.length === 3 ? label.slice(0, -1) : label}</summary>${items.slice(2).map(render)}</details>`}`;
  }
  function view() {
    renderedAt = new Date().toISOString();
    const since = localStorage.getItem(marker()) || first;
    if (!localStorage.getItem(marker())) localStorage.setItem(marker(), since);
    const { data, workspace } = state;
    const { progress, decisions: rawDecisions, reviews, events, runs, byId } = delivery(data, workspace, since);
    const visibleProgress = progress
      .filter(row => !row.project.goalProject)
      .map(row => ({
        ...row,
        blocked: row.blocked.filter(({ ticket }) => !recordingsReady(data, ticket))
      }));
    const managed = visibleProgress.filter(({ project }) => managerStatus(data, project));
    const remaining = visibleProgress.filter(row => !managed.includes(row));
    const decisions = homeDecisions(rawDecisions, data, workspace);
    const projectName = id => progress.find(p => p.project.id === id)?.project.name;
    const activity = event =>
      html`<article class="home-row"><div><p class="hint">${date(event.at)} · ${event.label}</p><strong>${event.ticket?.title ?? projectName(event.run.projectId)}</strong><p>${event.detail}</p></div>${event.run ? action('run', event.run.id, 'View run') : action('review', event.ticket.id, 'Review history')}</article>`;
    const card = ({
      project,
      total,
      accepted,
      reviews,
      verified,
      mission,
      held,
      resumed,
      active,
      waiting,
      blocked,
      queued,
      needs
    }) => {
      const first = dependencyActions(
        [...byId.values()].filter(t => t.projectId === project.id),
        project
      )[0];
      return html`<article class="panel home-card">
      <div class="toolbar"><h3>${project.name}</h3><span class="badge neutral">${project.autonomy ?? 'L1'}</span></div>
      ${
        total
          ? html`<label>${accepted} of ${total} tickets accepted<progress max="${total}" value="${accepted}"></progress></label>
        <p>${reviews} in review · ${verified} verified · ${needs} ${needs === 1 ? 'decision' : 'decisions'} · ${waiting} waiting on tickets</p>`
          : html`<p>No tickets scoped yet.</p>`
      }
      <p>${active ? html`<strong>Running</strong> · ${active.phaseName} · ${byId.get(active.ticketId)?.title || active.type}` : data.queueSettings?.paused ? 'Dispatch paused' : queued.length ? html`Queued · ${queued[0].ticket.title}` : total && accepted === total ? 'All current tickets accepted' : 'No worker running'}</p>
      ${first && html`<p class="dependency-tip">Unblock first · <button class="text-button" data-action="delivery" data-id="${project.id}">${first.roots.map(t => t.title).join(' + ')}</button> · ${first.affected.length} downstream</p>`}
      ${blocked.length > 0 && html`<details><summary>${blocked.length} technical ${blocked.length === 1 ? 'blocker' : 'blockers'}</summary>${blocked.map(({ ticket, step }) => html`<p><button class="text-button" data-action="ticket" data-id="${ticket.id}">${ticket.title}</button> ${step.next}</p>`)}</details>`}
      ${['L3', 'L4'].includes(project.autonomy) && mission && html`<p class="hint">Autopilot ${mission.status} · ${(mission.stopKind === 'waiting' ? mission.waiting.length + ' waiting' : mission.stopReason?.slice(0, 160)) || 'Limits of ' + mission.limits.maxMinutes + ' min and ' + mission.limits.maxTokens.toLocaleString() + ' tokens'}</p>`}
      ${mission?.replans?.length > 0 && html`<details><summary>Mission plans · ${mission.replans.length}</summary>${mission.replans.map(plan => html`<h4>${byId.get(plan.ticketId)?.title}</h4>${replanMarkup(plan)}`)}</details>`}
      ${held > 0 && html`<p>${held} ${held === 1 ? 'entry is' : 'entries are'} held by the same autopilot stop. Review the project before restarting.</p>`}
      ${resumed > 0 && html`<p class="hint">Routine decisions handled automatically · ${resumed} all time</p>`}
      ${project.context?.goals && html`<details><summary>Agreed goals</summary><p class="prewrap">${project.context.goals}</p></details>`}
      ${
        project.integration === true &&
        html`<details><summary>Integration queue</summary><p class="hint">Check up to 20 reviewed copies individually and together on a disposable base. Acceptance checks again before applying each change.</p>
      ${[...byId.values()]
        .filter(t => t.projectId === project.id && t.status === 'review' && t.workCopy?.status === 'active')
        .map(t => {
          const receipt = data.integrations?.find(i => i.ticketId === t.id);
          return html`<p>${t.title} · ${receipt ? date(receipt.at) + ' · ' + receipt.message : 'Unchecked'}</p>`;
        })}${action('integrate', project.id, 'Check ready copies')}</details>`
      }
      ${mission?.resolvedDecisions?.length > 0 && html`<p>Applied saved preferences on ${mission.resolvedDecisions.length} tickets for decision review.</p>`}
      ${resolutionSummary(data, project)}
      ${evidencePanel(data, project, date)}
      <div class="actions">${action('project-history', project.id, 'Project history')}${action('delivery', project.id, 'Delivery review')}${action('project', project.id, 'Board')}${action('knowledge', project.id, 'Knowledge')}${action('routines', project.id, 'Routines')}</div></article>`;
    };
    return html`<div class="delivery-home">${pageHeading('Home', 'Since ' + date(since), action('caught-up', workspace, 'Mark caught up'))}
      ${goals.view(progress, runs)}
      ${managed.length > 0 && html`<section><h2>Your deliveries</h2><div class="home-columns">${managed.map(({ project, needs }) => managerCard(state, project, needs))}</div></section>`}
      ${homeBlockers(remaining)}
      <section class="briefing"><h2>While you were away</h2>
      <div class="home-metrics">${[
        [events.length, events.length === 1 ? 'Milestone' : 'Milestones'],
        [decisions.length, decisions.length === 1 ? 'Decision' : 'Decisions'],
        [reviews.length, 'In review'],
        [runs.filter(r => r.status === 'running').length, 'Running']
      ].map(([n, label]) => html`<div><strong>${n}</strong> ${label}</div>`)}</div>
      ${events.slice(0, 1).map(activity)}${events.length > 1 && html`<details><summary>${events.length - 1} more ${events.length === 2 ? 'milestone' : 'milestones'}</summary>${events.slice(1).map(activity)}</details>`}
      ${!events.length && html`<p>No new completed work or checks recorded.</p>`}</section>
      <div class="home-columns">
      <section class="panel"><h2>Decisions for you</h2>${!decisions.length && html`<p>No decisions pending.</p>`}
      ${compact(decisions, ({ ticket, step, group }) => (group ? decisionCard(group, projectName(ticket.projectId), consequence(ticket, step, data)) : html`<article class="home-item"><p class="hint">${projectName(ticket.projectId)} · ${step.unblocks.length ? step.unblocks.length + ' downstream' : 'Decision'}</p><h3>${ticket.title}</h3><p>${ticket.questions.find(q => !q.answer)?.question || step.next}</p><p class="hint">${consequence(ticket, step, data)}</p>${action('ticket', ticket.id, step.action.label)}</article>`), 'decisions')}</section>
      <section class="panel"><h2>Try & review</h2>${!reviews.length && html`<p>No tickets in Review.</p>`}
      ${compact(
        reviews,
        ticket => {
          const latest = runs.findLast(
            r => r.ticketId === ticket.id && r.revision === ticket.revision && r.type === 'execute' && r.result?.summary
          );
          const check = runs.findLast(
            r => r.ticketId === ticket.id && r.revision === ticket.revision && r.type === 'verification'
          );
          const site =
            check?.status === 'succeeded' &&
            check.report?.passed &&
            check.context?.project?.testProfile?.browser?.webRoot;
          const shots = checkScreenshotGroups(ticket, runs).groups.some(g => g.scope === 'ticket');
          const dependants = [...byId.values()].filter(t => t.status !== 'done' && t.dependencies?.includes(ticket.id));
          return html`<article class="home-item"><p class="hint">${projectName(ticket.projectId)} · Revision ${ticket.revision}</p><h3>${ticket.title}</h3><p>${latest?.result.summary.slice(0, 180) || ticket.acceptance?.slice(0, 180)}</p>
        <p class="hint">${site ? 'Static preview available if files still match.' : shots ? 'Ticket-specific check screens saved.' : check?.report?.passed && check.status === 'succeeded' ? 'Passing check saved. Review verifies freshness.' : 'Review evidence and deliverables.'}</p>
        ${dependants.length > 0 && html`<p class="hint">After acceptance Peyton rechecks prerequisites for ${dependants.map(t => t.title).join(', ')}.</p>`}
        ${action('review', ticket.id, site ? 'Preview & review' : shots ? 'Inspect screens & review' : 'Review deliverables')}</article>`;
        },
        'reviews'
      )}</section></div>
      <div class="toolbar"><h2>Project progress</h2>${action('new-project', '', 'New project')}</div>

      <div class="home-columns">${remaining.map(card)}</div>
      <p class="hint">Space API spend including estimates and reservations · $${(data.aiUsage?.[workspace]?.total?.apiUsd ?? 0).toFixed(2)} all time</p></div>`;
  }
  async function handle(action, key) {
    if (await goals.handle(action, key)) return true;
    if (action === 'enable-inbox' || action === 'disable-inbox') {
      const project = state.data.projects.find(p => p.id === key && p.workspace === state.workspace);
      const policy = state.data.inboxPolicies?.find(p => p.projectId === key);
      if (!project || !policy) throw Error('Refresh this project.');
      const enabled = action === 'enable-inbox';
      await api('/api/projects/' + key + '/inbox-policy', {
        expectedUpdatedAt: project.updatedAt,
        version: policy.version,
        enabled,
        approve: enabled
      });
      await refresh();
      notify(enabled ? 'Automatic read-only checks enabled for L4 missions.' : 'Automatic Gmail checks disabled.');
      return true;
    }
    if (action === 'group-answer') {
      const g = state.data.decisionGroups.find(g => g.version === key);
      const project = state.data.projects.find(p => p.id === g?.projectId && p.workspace === state.workspace);
      if (!project || !g?.groupable) throw Error('Refresh the current decision.');
      openDialog(action, project.id, 'Review answer', String(groupDialog(g)), project.name);
      return true;
    }
    if (action === 'recover-project' || action === 'stop-recovery') {
      const stop = action === 'stop-recovery';
      if (!stop) {
        notify('Checking Git copies and replaying local tests…');
        const button = modal.querySelector('[data-action="recover-project"]');
        if (button) {
          button.dataset.action = 'stop-recovery';
          button.textContent = 'Stop recovery';
        }
      }
      try {
        await api('/api/projects/' + key + '/recovery' + (stop ? '/stop' : ''), {});
      } finally {
        if (!stop) {
          await refresh();
          if (modal.open && state.dialog?.kind === 'mission' && state.dialog.key === key) await handle('mission', key);
        }
      }
      return true;
    }
    if (['delivery', 'check-delivery', 'check-quality', 'mission'].includes(action)) {
      const project = state.data.projects.find(p => p.id === key && p.workspace === state.workspace);
      if (!project) throw Error('Project no longer available.');
      if (action === 'check-quality') {
        notify('Testing a disposable project build against independent scenarios…');
        await api('/api/projects/' + key + '/quality', {});
        await refresh();
        if (modal.open && state.dialog.kind === 'delivery' && state.dialog.key === key) await handle('delivery', key);
        notify('Independent QA complete. Review findings and gaps.');
      } else if (action === 'check-delivery') {
        notify('Checking a clean snapshot of the project…');
        try {
          await api('/api/projects/' + key + '/delivery', {});
        } finally {
          await refresh();
          if (modal.open && state.dialog.kind === 'delivery' && state.dialog.key === key) await handle('delivery', key);
        }
        notify('Project checks passed.');
      } else if (action === 'mission') {
        const readiness = await api('/api/projects/' + key + '/autopilot', undefined, 'GET');
        openDialog('mission', key, 'Review mission', String(missionForm(project, state.data, readiness)), project.name);
      } else
        openDialog(
          'delivery',
          key,
          'Delivery review',
          String(projectDelivery(project, state.data, date)),
          project.name
        );
      return true;
    }
    if (action === 'reveal-candidate') {
      const group = state.data.groups?.find(
        s =>
          (s.bundle?.key === key || (s.preparation?.status === 'passed' && s.preparation.bundle?.key === key)) &&
          s.candidate &&
          s.passed
      );
      if (!group?.bundle) throw Error('Refresh the combined build before opening it.');
      await api('/api/projects/' + group.projectId + '/integration', {
        action: 'reveal-candidate',
        key
      });
      return true;
    }
    if (action === 'integrate') {
      const ticketIds = state.data.tickets
        .filter(
          t =>
            t.projectId === key &&
            t.status === 'review' &&
            t.workCopy?.status === 'active' &&
            (t.dependencies ?? []).every(id => state.data.tickets.some(d => d.id === id && d.status === 'done'))
        )
        .slice(0, 20)
        .map(t => t.id);
      if (!ticketIds.length) throw Error('No separate copies with accepted prerequisites are ready.');
      notify('Checking individual copies and the combined build…');
      const results = await api('/api/projects/' + key + '/integration', { ticketIds });
      await refresh();
      notify(results.find(r => !r.passed)?.message ?? 'Integration checks passed. Acceptance is still yours.');
      return true;
    }
    if (action === 'caught-up') {
      localStorage.setItem(marker(), renderedAt);
      renderApp();
      notify('Briefing marked as read.');
      return true;
    }
    if (!['knowledge', 'routines'].includes(action)) return false;
    const project = state.data.projects.find(p => p.id === key && p.workspace === state.workspace);
    const content =
      action === 'knowledge'
        ? String(knowledge(project, state.data, date)) + String(preferenceList(state.data, project))
        : routines(project, state.data, date);
    openDialog(
      action,
      key,
      action === 'knowledge' ? 'Project knowledge' : 'Scheduled routines',
      String(content),
      project.name
    );
    return true;
  }
  async function submit(form, values, dialog) {
    if (await goals.submit(form, values, dialog)) return true;
    if (form.dataset.home === 'replay-build') {
      notify('Starting the checked offline demo. It closes when the checks finish.');
      const result = await api('/api/projects/' + values.projectId + '/review-builds/' + values.key + '/replay', {
        offline: true
      });
      notify('Offline replay passed ' + result.count + ' native checks. Tickets remain held.');
      return true;
    }
    if (form.dataset.home === 'record-window') {
      notify('Starting offline capture. Use the test app until it closes.');
      await api('/api/tickets/' + values.ticketId + '/recordings', {
        action: 'record',
        bundle: values.bundle,
        build: values.build,
        seconds: Number(values.seconds),
        automated: values.automated === 'on',
        offline: values.offline === 'on'
      });
      await refresh();
      notify('Recording saved for review.');
      return true;
    }
    if (['group-answer', 'forget-answer'].includes(form.dataset.home)) {
      const forget = form.dataset.home === 'forget-answer';
      await api(
        '/api/projects/' + dialog.key + '/decision-groups',
        forget ? { action: 'forget', ...values } : { ...values, remember: values.remember === 'on' }
      );
      if (state.dialog?.key === dialog.key && state.dialog.kind === dialog.kind) modal.close();
      await refresh();
      notify(forget ? 'Preference removed.' : 'Answers saved for review.');
      return true;
    }
    if (form.dataset.home === 'mission') {
      const selection = new FormData(form).getAll('selected').map(value => JSON.parse(String(value)));
      if (
        values.recoveryKey &&
        (selection.length ||
          values.trial ||
          values.localRepair ||
          values.modelRepair ||
          values.heldMode ||
          values.decisionsOnly)
      )
        throw Error('Run blocker recovery on its own.');
      if (selection.length && values.trial) throw Error('Choose selected tickets or one local check.');
      if (values.decisionsOnly === 'on') {
        if (!selection.length || values.localRepair || values.modelRepair || values.heldMode || values.trial)
          throw Error('Select only held decisions or recordings and turn off other checks.');
        const result = await api('/api/projects/' + dialog.key + '/autopilot', {
          action: 'resolve',
          plan: JSON.parse(values.plan),
          selection
        });
        if (state.dialog?.key === dialog.key && state.dialog.kind === 'mission') modal.close();
        await refresh();
        notify(
          result.unchanged
            ? 'No change since the last decision check.'
            : result.resolved + ' answered automatically · ' + result.open + ' still open.'
        );
        return true;
      }
      await api('/api/projects/' + dialog.key + '/autopilot', {
        action: 'start',
        ...(values.continueFrom ? { continueFrom: values.continueFrom } : {}),
        ...(values.recoveryKey ? { recoveryKey: values.recoveryKey } : {}),
        ...(selection.length ? { selection } : {}),
        ...(values.trial ? JSON.parse(values.trial) : {}),
        maxMinutes: Number(values.maxMinutes),
        ...(values.ticketTokens ? { ticketTokens: Number(values.ticketTokens) } : {}),
        maxTokens: Number(values.maxTokens),
        reviewCopy: values.reviewCopy === 'on',
        offlineRecovery: values.offlineRecovery === 'on',
        localWorkers: values.offlineRecovery === 'on' || values.localWorkers === 'on',
        subscriptionOnly: values.offlineRecovery === 'on' || values.subscriptionOnly === 'on',
        localRepair: values.localRepair === 'on',
        modelRepair: values.modelRepair === 'on',
        heldDraft: values.heldMode ? values.draftKey : undefined,
        reviewBuild: values.heldMode === 'build',
        plan: JSON.parse(values.plan)
      });
      if (state.dialog?.key === dialog.key && state.dialog.kind === 'mission') modal.close();
      await refresh();
      notify('Mission started.');
      return true;
    }
    if (!['routine', 'remember'].includes(form.dataset.home)) return false;
    const remember = form.dataset.home === 'remember';
    await api(
      '/api/projects/' + dialog.key + (remember ? '/decisions' : '/routines'),
      remember ? values : { ...values, hour: Number(values.hour), enabled: values.enabled === 'on' }
    );
    await refresh();
    if (modal.open && state.dialog.key === dialog.key && state.dialog.kind === dialog.kind)
      await handle(dialog.kind, dialog.key);
    notify(remember ? 'Project decision recorded.' : 'Routine saved.');
    return true;
  }
  return { view, handle, submit };
}
