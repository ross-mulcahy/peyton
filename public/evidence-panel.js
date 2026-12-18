import { html } from './html.js';

export function evidencePanel(data, project, date) {
  const tickets = data.tickets.filter(t => t.projectId === project.id),
    title = id => tickets.find(t => t.id === id)?.title || 'Ticket';
  const mission = data.autopilot?.find(m => m.projectId === project.id);
  const overlap = mission?.overlap;
  const groups = data.groups?.filter(s => s.projectId === project.id) ?? [];
  const group = groups.find(g => !g.candidate);
  const clips = data.recordings?.filter(c => c.projectId === project.id) ?? [];
  const executable = project.testProfile?.native?.executable;
  const choices =
    executable && project.isolation === 'ticket'
      ? tickets.filter(
          t =>
            t.workCopy?.status === 'active' &&
            t.status !== 'done' &&
            !t.appConnector &&
            !t.liveConfirmation &&
            data.queue?.some(j => j.ticketId === t.id && j.status === 'paused')
        )
      : [];
  const resolution = report =>
    report?.files?.length > 0 &&
    html`<ul>${report.files.map(f => html`<li><strong>${f.path}</strong> · ${f.outcome === 'merged' ? 'Merged' : f.outcome === 'identical' ? 'Identical changes' : f.reason || 'Shared file'}${f.conflicts ? ' · ' + f.conflicts + ' conflicting ' + (f.conflicts === 1 ? 'section' : 'sections') : ''}${semanticEvidence(f.semantic)}<div class="hint">${(f.competing ?? f.ticketIds).map(title).join(' · ')}${f.drift ? ' · Current project changed' : ''}</div></li>`)}</ul>${report.resolved + report.blocked > report.files.length && html`<p>Additional files exceed the comparison limit.</p>`}`;
  return html`${desktopReview(project, mission, tickets)}${conflictEvidence(project, mission?.conflictRepair, group, overlap)}${overlap?.unavailable ? html`<p>Could not compare the selected copies.</p>` : (overlap?.count > 0 || overlap?.drift > 0) && html`<details><summary>${overlap.resolved === undefined ? 'Integration risk · ' + overlap.count + ' shared files' : 'Mission start · ' + overlap.resolved + ' resolved · ' + overlap.blocked + ' unresolved'}</summary><p class="hint">Read-only comparison at mission start. No tests or changes to your files.</p>${resolution(overlap)}${overlap.alternatives?.length > 0 && html`<p>These groups combine without file conflicts. Tests and approvals are still pending.</p><ul>${overlap.alternatives.map(ids => html`<li>${ids.map(title).join(' + ')}</li>`)}</ul>`}</details>`}${groups.map(
    group => html`<details ${group.candidate && 'open'}><summary>${group.message}</summary>${group.adopted && html`<p class="hint">Signed Build ${group.adopted.build} · Saved evidence verified ${date(group.adopted.at)}. Prerequisite cleared for ${group.adopted.cleared} tickets. All prerequisites now met for ${group.adopted.unlocked}.</p>`}${!group.adopted && group.verification && html`<p class="hint">Peyton checked the saved Git copy${group.bundle && ' and build'} on ${date(group.verification.at)}. No live action was attempted.</p>`}
 ${group.candidate && group.passed && group.preparation?.status === 'passed' && group.preparation.bundle && html`<button type="button" class="button" data-action="reveal-candidate" data-id="${group.preparation.bundle.key}">Show signed Build ${group.preparation.bundle.build} in Finder</button>`}
 ${!group.adopted && group.candidate && group.passed && group.bundle && html`<button type="button" class="button" data-action="reveal-candidate" data-id="${group.bundle.key}">Show Build ${group.bundle.build} in Finder</button>`}<p class="hint">Last checked ${date(group.adopted?.at ?? group.at)} · ${group.ticketIds.map(title).join(' · ')}</p>
 ${resolution(group.resolution)}
 <ul>${(group.adopted ? group.preparation.checks : group.checks).map(c => html`<li>${c.name} · ${c.passed ? 'Passed' : 'Failed'}${c.tests?.count > 0 ? ' · ' + c.tests.count + ' tests' : ''}</li>`)}${group.probes.map(probe => html`<li>${probe.ticketIds.map(title).join(' + ')} · ${probe.passed ? 'Passed separately' : 'Failed separately'}</li>`)}</ul>
 ${group.preview && group.passed && html`<a href="/api/combined/${project.id}/${group.fingerprint}" target="_blank" rel="noopener">View combined preview</a>`}
 <p class="hint">${group.plan ? 'This build is a separate Git copy. Earlier signed-in checks belong to the original build. The ticket stays paused until any review findings and required live checks are resolved.' : 'These results cover the checked snapshot. Acceptance rechecks the individual copy.'}</p></details>`
  )}
 ${
   (choices.length > 0 || clips.length > 0) &&
   html`<details><summary>Desktop recordings · ${clips.length}</summary>
 <p class="hint">Use a paused ticket with an offline test app. Peyton records only this app’s windows on its initial display. No sound. You control the app during capture. The temporary app closes when time expires.</p>
 ${
   choices.length > 0 &&
   html`<form data-home="record-window"><label>Ticket<select name="ticketId">${choices.map(t => html`<option value="${t.id}">${t.title}</option>`)}</select></label>
 <label>App path in ticket copy<input required name="bundle" value="${executable.split('/Contents/MacOS/')[0]}"></label>
 <label>Build number<input required name="build" inputmode="numeric" pattern="[0-9]+"></label><label>Seconds<input type="number" name="seconds" value="30" min="5" max="120" required></label>
 ${project.testProfile.native.desktop?.length > 0 && html`<label><input type="checkbox" name="automated"> Run the configured offline desktop steps automatically</label>`}
 <label><input type="checkbox" name="offline"  required> This app can run offline with test data.</label>
 <button class="button" type="submit">Launch &amp; record</button></form>`
 }
 ${clips.map(
   c => html`<details><summary>${title(c.ticketId)} · Build ${c.build} · ${Math.round(c.seconds)} s</summary>
 <p class="hint">${date(c.at)} · ${c.bundle} · Recorded for review</p>
 ${c.steps?.length > 0 && html`<ol>${c.steps.map(s => html`<li>${s.action} · ${s.target} · ${s.expect}</li>`)}</ol>`}
 <video controls preload="none" class="desktop-recording" src="/api/tickets/${c.ticketId}/recordings/${c.id}"></video>
 <button class="text-button" type="button" data-action="ticket" data-id="${c.ticketId}">Open ticket</button></details>`
 )}</details>`
 }`;
}

function semanticEvidence(result) {
  if (!result) return '';
  const labels = {
    model: 'model repair',
    property: 'Swift properties',
    argument: 'initializer arguments',
    mapping: 'dictionary entries',
    object: 'JSON keys',
    function: 'function definitions'
  };
  const rules = result.rules.map(rule => labels[rule]).filter(Boolean);
  return html`<div>Matched ${result.resolved} of ${result.total} disputed sections${rules.length ? ' · ' + rules.join(', ') : ''}</div>${result.hazards.includes('key') && html`<div>Both edits assign different values to the same dictionary key. Check whether the entries need distinct identifiers.</div>`}${result.lines?.length > 0 && html`<div class="hint">Unresolved edits located at base lines ${result.lines.join(', ')}</div>`}${result.hazards.includes('function') && html`<div>Both edits redefine the same function.</div>`}`;
}

function expectationEvidence(tests) {
  if (!tests?.length) return '';
  return html`<h4>Test expectations · static review</h4>
    ${tests.map(
      t => html`<p>${t.path} · ${t.count} tests · ${t.assertions} assertion sites${t.resolved > 0 && ' · ' + t.resolved + (t.resolved === 1 ? ' lookup repaired' : ' lookups repaired')}${t.lines?.length > 0 && ' · lines ' + t.lines.join(', ')}</p>
      ${
        t.findings.length > 0 &&
        html`<ul>${t.findings.map(
          f => html`<li><strong>${f.policy ? 'Check acceptance criteria' : 'Review exact output'}</strong>
        <p>The test at line ${f.line} omits ${f.fields.join(', ')} from its expected output. The test at line ${f.peer} retains formatting in another fixture.${f.sourceLines?.length > 0 && ' Related keys appear in ' + t.source + ' at ' + f.sourceLines.join(', ') + '.'}</p>
        <p>${f.policy ? 'Keep the restrictive check. Confirm where the style restriction applies before changing the implementation. Preserve checks for unsafe content.' : 'Compare the intended output. If the formatting is intentional, include it in the exact expectation and retain the other assertions.'}</p></li>`
        )}</ul>`
      }`
    )}
    <p class="hint">Static comparison only. No tests edited or run by this comparison.</p>`;
}

function desktopReview(project, mission, tickets) {
  const preview = mission?.conflictRepair?.preview;
  if (!preview) return '';
  if (!preview.ready)
    return html`<p role="status">Desktop preview stopped during ${preview.step}. Tickets remain held.</p>`;
  const path = '/api/projects/' + project.id + '/review-builds/' + preview.key + '/';
  const selected = tickets.filter(t => mission.ticketIds.includes(t.id));
  const questions = selected.reduce((sum, t) => sum + (t.questions?.filter(q => !q.answer).length ?? 0), 0);
  const proof = mission.preflightHolds?.filter(h => h.recordings?.length).length ?? 0;
  return html`<section class="offline-review"><h4>Ready for offline review · v${preview.identity.version} · Build ${preview.identity.build}</h4>
 <p>${selected.length} tickets · ${preview.count} native checks passed · ${preview.images.length} screenshots${preview.steps > 0 && ' · ' + preview.steps + ' observed steps'}</p>
 <form data-home="replay-build"><input type="hidden" name="key" value="${preview.key}"><input type="hidden" name="projectId" value="${project.id}"><button type="submit" class="button">Replay offline demo</button></form>
 <p class="hint">Runs the checked snapshot in a sandbox and closes it automatically. No installation or live access.</p>
 ${preview.recording ? html`<video controls preload="none" class="desktop-recording" aria-label="Offline demo recording" src="${path}capture.mp4"></video>` : html`<p class="hint">Window recording unavailable. Review the saved screenshots.</p>`}
 <details><summary>View screenshots</summary><ul>${preview.images.map(image => html`<li><a href="${path}${image.name}" target="_blank" rel="noopener">${image.name.replace(/\.png$/, '').replaceAll('-', ' ')}</a></li>`)}</ul></details>
 <p>${questions} unanswered ${questions === 1 ? 'question' : 'questions'}${proof > 0 && html` · Earlier recordings to review for ${proof} ${proof === 1 ? 'ticket' : 'tickets'}`}. Acceptance remains separate.</p></section>`;
}

function heldEvidence(checks) {
  if (!checks) return '';
  return html`<ul>${Object.entries(checks).map(([stage, check]) => html`<li>${stage === 'before' ? 'Saved draft' : 'Correction'} · ${check.passed ? 'Passed' : 'Did not pass'}<ul>${check.results.map(r => html`<li>${r.name} · ${r.count ? r.count + ' tests · ' + r.failed + ' failed' : r.passed ? 'Passed' : 'No verified pass'}</li>`)}</ul></li>`)}</ul>`;
}

function conflictEvidence(project, receipt, group, overlap) {
  if (!receipt) return '';
  const result = receipt.draft && group?.draft === receipt.draft ? group : null;
  const label = result
    ? result.passed
      ? 'Combined tests passed'
      : 'Combined tests failed'
    : {
        requested: 'Requested',
        pending: 'Comparing changes',
        draft: receipt.heldChecks
          ? (receipt.heldChecks.after ?? receipt.heldChecks.before).passed
            ? 'Offline checks passed · still held'
            : 'Offline checks failed · still held'
          : 'Syntax checked · untested',
        blocked: 'Needs review',
        skipped: 'Skipped'
      }[receipt.status] || 'Interrupted';
  const dep = receipt.dependency;
  const total = overlap?.files?.reduce((sum, f) => sum + (f.conflicts ?? 0) + (f.semantic?.resolved ?? 0), 0);
  const remaining = receipt.files?.reduce((sum, f) => sum + f.sections, 0);
  return html`<details><summary>${receipt.heldChecks ? 'Held draft' : receipt.localOnly ? 'Local repair' : 'Model repair'} · ${label}</summary>${total > 0 && remaining !== undefined && remaining <= total && html`<p>Local comparison · ${total - remaining} of ${total} disputed sections resolved · ${remaining} left for review</p>`}
  ${
    dep &&
    html`<p>Fixture ID ${dep.from} → ${dep.to} on a disposable copy · ${dep.oldCount} → ${dep.remaining} disputed sections after ID repair</p>
  <ul>${dep.files.map(f => html`<li>${f.path} · original lines ${f.lines.join(', ')}</li>`)}</ul>`
  }${receipt.functions?.length > 0 && html`<ul>${receipt.functions.map(f => html`<li>${f.path} · ${f.caller} → ${f.name} · ${f.resolved ? f.resolved + (f.resolved === 1 ? ' section resolved locally' : ' sections resolved locally') : f.receiver ? 'Rebound to ' + f.receiver : 'Linked for review'}${f.steps && ' · Moved ' + f.steps.count + ' steps from ' + f.steps.from + ' to ' + f.steps.to}</li>`)}</ul>`}${receipt.bodies?.length > 0 && html`<p>Whole functions · ${receipt.bodies.map(b => b.name).join(', ')} · ${receipt.replacements} replacement slots</p>`}<p>${receipt.message || 'One proposal for the selected copies.'}</p>
 ${receipt.files?.length > 0 && html`<ul>${receipt.files.map(f => html`<li>${f.path} · ${f.sections} sections</li>`)}</ul>`}
 ${receipt.sections?.map(f => html`<p>${f.path} · Resolved locally · ${f.rules.join(', ')}</p>`)}
 ${receipt.correction && html`<p>${receipt.correction.path} · ${receipt.correction.name} · ${receipt.correction.reason}</p>`}
 ${heldEvidence(receipt.heldChecks)}
 ${expectationEvidence(receipt.expectations)}
 ${receipt.draft && html`<a href="/api/projects/${project.id}/conflict-drafts/${receipt.draft}" target="_blank" rel="noopener">Review draft replacements</a>`}
 <p class="hint">${receipt.calls ?? 0} model calls · ${receipt.tokens ?? 0} tokens · No files applied or tickets accepted.</p></details>`;
}
