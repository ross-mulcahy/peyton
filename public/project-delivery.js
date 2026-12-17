import { qualityPanel } from './quality.js';
import { html } from './html.js';
import { nextStep } from './next-step.js';
import { verifiedByPeyton } from './ui-state.js';

// Each ticket contributes once to every root in its dependency graph.
// Compare whole sets too, so two shared prerequisites are never counted as
// independent unlocks. A missing edge or cycle has no actionable shortcut.
export function dependencyActions(tickets, project) {
  const byId = new Map(tickets.map(t => [t.id, t]));
  const verified = ['L2', 'L3', 'L4'].includes(project.autonomy);
  const groups = new Map();
  for (const item of tickets.filter(t => t.status !== 'done')) {
    const roots = new Set(),
      visited = new Map(),
      path = new Set();
    let invalid = false;
    const visit = t => {
      if (!t || path.has(t.id)) {
        invalid = true;
        return true;
      }
      if (visited.has(t.id)) return visited.get(t.id);
      path.add(t.id);
      const pending = (t.dependencies ?? []).map(id => visit(byId.get(id))).some(Boolean);
      path.delete(t.id);
      const unmet =
        t !== item &&
        t.status !== 'done' &&
        !(
          item.status !== 'review' &&
          verified &&
          verifiedByPeyton(t) &&
          t.phases.every(p => p.status === 'completed') &&
          !t.questions.some(q => !q.answer) &&
          !t.decisionReviews?.some(r =>
            ['pending', 'running', 'ready', 'failed', 'interrupted', 'awaiting_provider'].includes(r.status)
          ) &&
          (!t.liveConfirmation || t.liveConfirmation.status === 'confirmed')
        );
      if (unmet && !pending) roots.add(t.id);
      visited.set(t.id, pending || unmet);
      return pending || unmet;
    };
    visit(item);
    if (invalid || !roots.size) continue;
    const ids = [...roots].sort(),
      key = JSON.stringify(ids);
    if (!groups.has(key)) groups.set(key, { roots: ids.map(id => byId.get(id)), affected: [] });
    groups.get(key).affected.push(item);
  }
  return [...groups.values()].sort(
    (a, b) => b.affected.length / b.roots.length - a.affected.length / a.roots.length || a.roots.length - b.roots.length
  );
}

export function autonomyMetrics(tickets, runs) {
  const outcomes = tickets
    .map(
      t =>
        (t.reviews ?? [])
          .filter(r => ['accept', 'request_changes'].includes(r.decision))
          .sort((a, b) => a.at.localeCompare(b.at))[0]
    )
    .filter(Boolean);
  const failures = runs.filter(
    r => r.phaseId && r.status === 'failed' && ['execute', 'verification', 'review'].includes(r.type)
  );
  const recovered = failures.filter(r =>
    runs.some(
      s =>
        s.ticketId === r.ticketId &&
        s.revision === r.revision &&
        s.phaseId === r.phaseId &&
        s.type === r.type &&
        s.startedAt >= r.endedAt &&
        s.status === 'succeeded' &&
        (s.type === 'execute'
          ? s.result?.outcome === 'completed'
          : s.type === 'verification'
            ? s.report?.passed
            : s.review?.verdict === 'approve')
    )
  );
  const repeats = tickets.reduce((n, t) => {
    const qs = t.questions.map(q => q.question?.trim().toLowerCase().replace(/\s+/g, ' ')).filter(Boolean);
    return n + qs.length - new Set(qs).size;
  }, 0);
  return {
    reviewed: outcomes.length,
    first: outcomes.filter(r => r.decision === 'accept').length,
    failures: failures.length,
    recovered: recovered.length,
    repeats,
    readOnlyChanges: runs.filter(r => r.type === 'execute' && r.allowEdits === false && r.activityLedger?.files?.length)
      .length,
    rejected: runs.filter(r => r.rejectedResult?.outcome === 'completed' && r.claimCheck?.passed === false).length,
    permissions: tickets.reduce(
      (n, t) =>
        n +
        (t.decisionReviews ?? []).filter(
          r => r.proposal?.permissionRequest && r.status === 'applied' && r.appliedBy !== 'peyton'
        ).length,
      0
    )
  };
}
const ratio = (a, b) => (b ? Math.round((a / b) * 100) + '% (' + a + '/' + b + ')' : 'No observations');
const link = t =>
  html`<button type="button" class="text-button" data-action="${t.status === 'review' ? 'review' : 'ticket'}" data-id="${t.id}">${t.title}</button>`;

export function projectDelivery(project, data, date) {
  const tickets = data.tickets.filter(
    t => t.projectId === project.id && t.workspace === project.workspace && !t.deletedAt
  );
  const open = tickets.filter(t => t.status !== 'done');
  const reviews = open.filter(t => t.status === 'review');
  const runs = data.runs.filter(
    r => r.projectId === project.id && !r.deletedAt && tickets.some(t => t.id === r.ticketId)
  );
  const groups = dependencyActions(tickets, project);
  const m = autonomyMetrics(tickets, runs);
  const mission = data.autopilot?.find(s => s.projectId === project.id);
  const clicks = data.controls?.find(s => s.projectId === project.id);
  const receipt = data.deliveries?.find(s => s.projectId === project.id);
  const changed =
    receipt && (receipt.projectUpdatedAt !== project.updatedAt || tickets.some(t => t.updatedAt > receipt.at));
  const canCheck =
    project.integration === true &&
    project.path &&
    project.testProfile?.enabled &&
    project.testProfile.checkAfterBuild !== false &&
    !project.testProfile.ticketIds?.length &&
    !project.testProfile.browser?.url;
  const constraints = project.context?.constraints;
  const repairReason = ticket => {
    const run = runs.findLast(
      r =>
        r.ticketId === ticket.id &&
        r.revision === ticket.revision &&
        ['execute', 'verification', 'review'].includes(r.type)
    );
    if (run?.status !== 'failed') return nextStep(ticket, data).next;
    const repair = mission?.repairs?.some(r => r.ticketId === ticket.id);
    return (
      (repair ? 'Repair attempted. ' : '') +
      ({
        local_tests: 'Local test assertion failed.',
        risk_probe: 'Risk evidence is incomplete.',
        test_integrity: 'The test integrity check failed.'
      }[run.failureKind] ?? 'Inspect the failed ' + run.phaseName + ' run before resuming.')
    );
  };
  return html`<div class="delivery-report">
    <section><h2>${tickets.length - open.length} of ${tickets.length} tickets accepted</h2>
      <p>${project.context?.goals || project.brief || 'No outcome recorded.'}</p>
      ${constraints && html`<p class="hint">${constraints}</p>`}
      <p>${reviews.length} in review · ${reviews.filter(verifiedByPeyton).length} verified · ${open.length - reviews.length} unfinished</p>
    </section>
    ${qualityPanel(project, data, date, canCheck)}
    <section><h2>Project build</h2>
      <p>${receipt ? date(receipt.at) + ' · ' + receipt.message : 'No project-wide check recorded.'}</p>
      ${changed && html`<p>Project records changed after this check.</p>`}
      ${(canCheck || receipt) && html`<p class="hint">Checks cover a clean snapshot of the project folder at check time. Separate copies join this build after acceptance.</p>`}
      ${canCheck ? html`<button type="button" class="button" data-action="check-delivery" data-id="${project.id}">Check project build</button>` : html`<p>Enable integration with a project folder and project-wide post-build checks. Running URLs are excluded.</p>`}
    </section>
    ${
      groups.length > 0 &&
      html`<section><h2>What to unblock first</h2><p class="hint">Ranked by affected tickets per prerequisite. Further work and approvals can remain.</p>
      ${groups.map(
        g => html`<details><summary>${g.roots.map(t => t.title).join(' + ')} · ${g.affected.length} downstream</summary>
      ${g.roots.map(t => html`<p>${link(t)} · ${repairReason(t)}</p>`)}
      <p class="hint">Waiting on this set · ${g.affected.map(t => t.title).join(', ')}</p></details>`
      )}</section>`
    }
    <section><h2>Ready to inspect</h2>${!reviews.length && html`<p>No open reviews.</p>`}
      ${reviews.map(t => {
        const receipt = data.integrations?.find(r => r.ticketId === t.id && r.revision === t.revision);
        return html`<p>${link(t)} · ${verifiedByPeyton(t) ? 'Verified' : 'Verification incomplete'}${t.workCopy?.status === 'active' ? ' · ' + (receipt ? date(receipt.at) + ' · ' + receipt.message : 'Separate copy unchecked') : ''}</p>`;
      })}</section>
    <section><h2>Remaining work</h2>${open.length > reviews.length && html`<details ${open.length - reviews.length <= 4 ? 'open' : ''}><summary>${open.length - reviews.length} unfinished</summary>${open.filter(t => t.status !== 'review').map(t => html`<p>${link(t)} · ${repairReason(t)}</p>`)}</details>`}
    ${open.length === reviews.length && html`<p>${tickets.length ? 'No unfinished phases recorded. Compare the project build with your goals before sign-off.' : 'Scope the outcome to begin.'}</p>`}</section>
    <section><h2>Autonomy</h2>
      ${mission && html`<p>Last mission · ${mission.status} · ${mission.repairs?.length ?? 0} bounded repairs · ${mission.recoveries?.length ?? 0} failure stops cleared</p>`}
      <p>${clicks ? 'Since ' + date(clicks.since) + ' · ' + (clicks.mission ?? 0) + ' mission starts · ' + (clicks.start ?? 0) + ' queue starts · ' + (clicks.resume ?? 0) + ' manual resumes' : 'No manual starts or resumes recorded since tracking began.'}</p>
      <p class="hint">Across retained tickets and runs, including owner-assisted fixes</p>
      <dl>${[
        ['First review accepted', ratio(m.first, m.reviewed)],
        ['Failed runs followed by success in the same phase and revision', ratio(m.recovered, m.failures)],
        ['Repeated questions on the same ticket', m.repeats],
        ['Owner permission approvals', m.permissions],
        ['Completion claims rejected by checks', m.rejected],
        ['Read-only runs with file-change events', m.readOnlyChanges]
      ].map(([label, n]) => html`<div><dt>${label}</dt><dd>${n}</dd></div>`)}</dl>
      <p class="hint">Claim checks flag evidence problems. They cannot detect every false completion or unauthorised action.</p>
    </section>
  </div>`;
}
