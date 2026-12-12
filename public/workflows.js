import { pendingIdea, projectIdea, currentProject, scopedCaptures } from '/capture-scope.js';
export function createWorkflowUI({
  state,
  $,
  escape,
  api,
  openDialog,
  refresh,
  notify,
  ticketDialog,
  providerName,
  workerFields,
  syncRunOptions,
  planProject,
  screenshots = () => '',
  checkScreenshots = () => ''
}) {
  const date = value => new Date(value).toLocaleString();
  let selectedArtifact = '';
  const projects = workspace => state.data.projects.filter(project => project.workspace === workspace);
  const projectOptions = (workspace, selected, placeholder = 'Choose a project') =>
    `<option value="">${placeholder}</option>` +
    projects(workspace)
      .map(
        project =>
          `<option value="${project.id}" ${project.id === selected ? 'selected' : ''}>${escape(project.name)}</option>`
      )
      .join('');

  function inboxView() {
    const project = currentProject(state);
    const captures = scopedCaptures(state).toReversed();
    const pending = captures.filter(pendingIdea),
      converted = captures.filter(capture => !pendingIdea(capture));
    const row = capture => {
      const created = capture.createdProjectId;
      const linkedId = capture.ticketId || created;
      const missing = created
        ? !state.data.projects.some(project => project.id === created)
        : capture.ticketId && !state.data.tickets.some(ticket => ticket.id === capture.ticketId);
      const action = created
        ? 'project'
        : capture.ticketId
          ? 'ticket'
          : projectIdea(capture)
            ? 'create-project-from-idea'
            : 'convert-capture';
      const title = missing
        ? created
          ? 'Project is in Trash'
          : 'Ticket is in Trash'
        : created
          ? 'Open project'
          : capture.ticketId
            ? 'Open ticket'
            : projectIdea(capture)
              ? 'Create project'
              : 'Turn into ticket';
      return `<article class="capture-card"><div><span class="hint">${escape(date(capture.createdAt))}${capture.source?.type === 'icloud' ? ' · From iCloud' : ''} · ${escape(projectIdea(capture) && !created ? 'New project idea' : state.data.projects.find(project => project.id === capture.projectId)?.name || 'Project to decide')}</span><p class="prewrap">${escape(capture.text)}</p>${projectIdea(capture) && capture.proposedProjectName ? `<p class="hint">Suggested new project name: ${escape(capture.proposedProjectName)}</p>` : ''}${capture.source?.warning ? `<p class="hint">${escape(capture.source.warning)}</p>` : ''}</div><div class="capture-actions"><button class="button ${linkedId ? '' : 'primary'}" data-action="${action}" data-id="${linkedId || capture.id}" ${missing ? 'disabled' : ''}>${title}</button><button class="text-button danger" type="button" data-action="delete-item" data-kind="captures" data-id="${capture.id}" ${state.data.active ? 'disabled' : ''}>Delete idea</button></div></article>`;
    };
    return `<div class="page-heading"><div><p class="eyebrow">${escape(project?.name ?? state.workspace.toUpperCase())} INBOX</p><h1 id="page-title" tabindex="-1">${project ? 'Ideas for this project' : 'Catch the idea. Decide the details later.'}</h1><p>${project ? `New captures and tickets stay in ${escape(project.name)}. Project selection is fixed while you are here.` : 'iCloud ideas start new projects. Other captures can become tickets when you are ready.'}</p>${project ? '<button class="text-button" type="button" data-action="project" data-id="">All projects</button>' : '<button class="text-button" type="button" data-action="view" data-id="icloud">Capture a new project from your iPhone</button>'}</div><button class="button primary" data-action="capture">+ Capture idea</button></div><div class="toolbar"><strong>${pending.length} ${pending.length === 1 ? 'idea' : 'ideas'} to organise</strong><span class="hint">Creating a project drafts a plan for review. Tickets start only when you choose.</span></div>${pending.length ? `<div class="row-list">${pending.map(row).join('')}</div>` : `<div class="empty-state"><h2>A little room for your next idea.</h2><p>${project ? 'Capture a suggestion for this project, or add a new ticket from its board.' : 'Capture an idea here or send a new-project idea from your iPhone.'}</p><button class="button" data-action="capture">Capture an idea</button></div>`}${converted.length ? `<details><summary>Previously organised (${converted.length})</summary><div class="row-list">${converted.map(row).join('')}</div></details>` : ''}`;
  }
  function captureDialog() {
    const project = currentProject(state);
    openDialog(
      'capture',
      '',
      project ? `Capture for ${project.name}` : 'What’s on your mind?',
      `<form id="capture-form" action="/api/captures" method="post"><div class="field"><label for="capture-text">Idea or task *</label><textarea id="capture-text" name="text" rows="5" maxlength="8000" required autofocus placeholder="Something to do, explore, or remember…"></textarea></div>${project ? `<p class="notice">Project: <strong>${escape(project.name)}</strong> · ${project.workspace === 'work' ? 'Work' : 'Personal'}. This capture stays in this project.</p><input type="hidden" name="workspace" value="${project.workspace}"><input type="hidden" name="projectId" value="${project.id}">` : `<fieldset class="capture-workspace"><legend>Save to</legend>${['work', 'personal'].map(workspace => `<div><input id="capture-${workspace}" type="radio" name="workspace" value="${workspace}" ${state.workspace === workspace ? 'checked' : ''}><label for="capture-${workspace}">${workspace === 'work' ? 'Work' : 'Personal'}</label></div>`).join('')}</fieldset><div class="field"><label for="capture-project">Project (optional)</label><select id="capture-project" name="projectId">${projectOptions(state.workspace, '', 'Decide later')}</select></div>`}<div class="form-footer"><span class="hint">Saved locally. No AI call.</span><button class="button primary" type="submit">${project ? 'Save to project Inbox' : 'Save to Inbox'}</button></div></form>`,
      'QUICK CAPTURE'
    );
  }
  function convertDialog(captureId) {
    const capture = state.data.captures.find(capture => capture.id === captureId);
    if (projectIdea(capture)) return createProjectDialog(captureId);
    const project = state.data.projects.find(project => project.id === capture.projectId);
    openDialog(
      'convert-capture',
      captureId,
      project ? `Create a ticket in ${project.name}` : 'Give this idea a project',
      projects(capture.workspace).length
        ? `<form id="convert-capture-form" action="/api/captures/${capture.id}/convert" method="post">${project ? `<p class="notice">Project: <strong>${escape(project.name)}</strong>. This idea belongs to this project.</p><input type="hidden" name="projectId" value="${project.id}">` : `<div class="field"><label for="convert-project">Project *</label><select id="convert-project" name="projectId" required>${projectOptions(capture.workspace, '')}</select></div>`}<div class="field"><label for="convert-title">Ticket title *</label><input id="convert-title" name="title" required maxlength="200" value="${escape(capture.text.split('\n')[0].slice(0, 200))}"></div><p class="prewrap notice">${escape(capture.text)}</p><p class="hint">The original idea becomes the requirements. The new ticket stays in Inbox, unassigned, until you refine it.</p><div class="form-footer"><span class="hint">${capture.workspace === 'work' ? 'Work' : 'Personal'} workspace</span><button class="button primary" type="submit">Create Inbox ticket</button></div></form>`
        : '<p class="notice">Your idea is safely captured. Create a project in this workspace first, then return to Inbox.</p><button class="button primary" data-action="new-project">Create a project</button>',
      'ORGANISE YOUR INBOX'
    );
  }
  function createProjectDialog(captureId) {
    const capture = state.data.captures.find(capture => capture.id === captureId);
    if (!capture || capture.createdProjectId || capture.ticketId) return;
    openDialog(
      'create-project-from-idea',
      captureId,
      'Give this project idea a home',
      `<form id="idea-project-form" action="/api/captures/${captureId}/create-project" method="post"><p class="notice">Creates a new ${capture.workspace === 'work' ? 'Work' : 'Personal'} project. This idea will not be attached to an existing project.</p><div class="field"><label for="idea-project-name">New project name *</label><input id="idea-project-name" name="name" required maxlength="100" value="${escape(capture.proposedProjectName || capture.text.split('\n')[0].slice(0, 100))}"></div><div class="field"><label for="idea-project-brief">Project scope & brief *</label><textarea id="idea-project-brief" name="brief" rows="6" required maxlength="20000">${escape(capture.text)}</textarea></div><p class="hint">Peyton will map out the project and draft tickets with requirements, acceptance criteria, and phases. Review and edit the drafts before importing them; execution stays under your control.</p>${workerFields(undefined, capture.workspace)}<div class="field"><label for="idea-planning-budget">DeepSeek planning API budget · USD</label><input id="idea-planning-budget" name="paidLimitUsd" type="number" min="0" max="10000" step="0.000001" value="0"><p class="hint">Codex uses your ChatGPT allowance. A paid DeepSeek call requires a separate cost approval.</p></div><button class="button primary" type="submit">Create project & draft plan</button></form>`,
      'NEW PROJECT IDEA'
    );
    syncRunOptions();
  }
  function runOutput(run, latest = false) {
    const result = run.result;
    return `<article class="review-output"><div class="actions"><h3>${escape(run.phaseName)}</h3><span class="badge neutral">${escape(run.status)} · ${latest ? 'latest attempt' : 'earlier attempt'}</span><span class="hint">${providerName(run.provider)} · ${escape(date(run.startedAt))}</span></div>${result ? `<p class="prewrap">${escape(result.summary)}</p>${result.deliverables?.length ? `<ul>${result.deliverables.map(deliverable => `<li class="prewrap">${escape(deliverable)}</li>`).join('')}</ul>` : ''}` : '<p class="hint">No structured result was returned for this attempt.</p>'}${run.artifacts?.length ? `<div class="artifact-list">${run.artifacts.map(artifact => `<button class="artifact-button" data-action="preview-artifact" data-id="${artifact.id}" data-run="${run.id}"><span class="artifact-kind">${artifact.kind === 'diff' ? 'DIFF' : 'FILE'}</span><span>${escape(artifact.path)}</span><span class="hint">${(artifact.bytes / 1024).toFixed(1)} KiB</span></button>`).join('')}</div>` : '<p class="hint">No file snapshots were recorded for this run. Text-only and older runs can still be reviewed here.</p>'}${run.artifactWarnings?.length ? `<details><summary>Snapshot limitations (${run.artifactWarnings.length})</summary><ul>${run.artifactWarnings.map(warning => `<li>${escape(warning)}</li>`).join('')}</ul></details>` : ''}${run.error ? `<p class="error">${escape(run.error)}</p>` : ''}<div class="actions"><button class="text-button" data-action="run" data-id="${run.id}">Open full run record</button>${result ? `<a class="text-button" href="/api/runs/${run.id}/output" download>Download text output</a>` : ''}</div></article>`;
  }
  async function reviewDialog(ticketId) {
    const feedback =
      state.dialog?.kind === 'deliverable-review' && state.dialog.key === ticketId
        ? $('#review-feedback')?.value || ''
        : '';
    await refresh(false);
    const ticket = state.data.tickets.find(ticket => ticket.id === ticketId);
    const project = state.data.projects.find(project => project.id === ticket.projectId);
    const runs = state.data.runs.filter(
      run =>
        ['execute', 'verification'].includes(run.type) && run.ticketId === ticketId && run.revision === ticket.revision
    );
    const older = state.data.runs.filter(
      run =>
        ['execute', 'verification'].includes(run.type) && run.ticketId === ticketId && run.revision !== ticket.revision
    );
    const latestByPhase = new Map(runs.map(run => [run.phaseId, run.id]));
    const completed = ticket.phases.filter(phase => phase.status === 'completed');
    const restartPhase = completed.find(p => /^build$/i.test(p.name.trim())) ?? completed[0];
    const active = runs.some(run => run.status === 'running');
    const waitingReview = (ticket.decisionReviews ?? []).some(review =>
      ['pending', 'awaiting_provider', 'running', 'ready', 'failed', 'interrupted'].includes(review.status)
    );
    const canAccept =
      !waitingReview && ticket.status === 'review' && completed.length === ticket.phases.length && !active;
    const canRequest =
      !waitingReview && ['review', 'done', 'ready'].includes(ticket.status) && completed.length > 0 && !active;
    selectedArtifact = '';
    openDialog(
      'deliverable-review',
      ticketId,
      `Review: ${ticket.title}`,
      `<div id="review-stale" class="notice" hidden>This ticket changed since this review opened. <button class="text-button" data-action="review" data-id="${ticketId}">Refresh review</button></div><section class="review-criteria"><h2>What you’re accepting</h2><p class="hint">${escape(project.name)} · Revision ${ticket.revision} · ${escape(ticket.status.replaceAll('_', ' '))}</p><details><summary>Requirements</summary><p class="prewrap">${escape(ticket.requirements || 'No requirements recorded.')}</p></details><h3>Acceptance criteria</h3><p class="prewrap">${escape(ticket.acceptance || 'No acceptance criteria recorded.')}</p></section><section><h2>Outputs for this revision</h2>${runs.length ? runs.map(run => runOutput(run, latestByPhase.get(run.phaseId) === run.id)).join('') : '<p class="hint">No AI runs for this revision. Review the manual completion evidence below.</p>'}${ticket.phases
        .filter(phase => phase.evidence)
        .map(
          phase =>
            `<details><summary>${escape(phase.name)} · completion evidence</summary><p class="prewrap">${escape(phase.evidence)}</p></details>`
        )
        .join(
          ''
        )}</section><section id="artifact-preview" hidden><h2 id="artifact-preview-title" tabindex="-1">Saved file preview</h2><p id="artifact-preview-status" role="status"></p><div id="artifact-preview-content"></div></section>${checkScreenshots(ticket)}${screenshots(ticket, { review: true })}<section><h2>Your review</h2>${waitingReview ? '<p class="notice">Resolve Peyton’s decision assessment in Questions & Decisions before accepting or reopening deliverables.</p>' : ''}${active ? '<p class="notice">A run is active. Wait for it to finish or cancel it before recording a decision.</p>' : ''}${!canAccept && ticket.status !== 'done' ? '<p class="hint">Acceptance is available after every phase is complete and the ticket is in Review.</p>' : ''}${ticket.status === 'done' ? '<p class="notice">This ticket is accepted. You can reopen a completed phase by requesting changes.</p>' : ''}<form id="deliverable-review-form" action="/api/tickets/${ticketId}/review" method="post"><div class="field"><label for="review-feedback">Feedback · required when requesting changes</label><textarea id="review-feedback" name="feedback" rows="4" maxlength="10000">${escape(feedback)}</textarea></div><p id="review-restart-help" class="hint">Requesting changes saves your feedback and queues ${escape(restartPhase?.name || 'the completed phase')} using saved assignments and project access; the later phases reopen too. Spending approvals, global pause and genuine blockers still apply. Final acceptance remains yours.</p><details><summary>Choose a different restart phase</summary><div class="field"><label for="review-phase">Restart from</label><select id="review-phase" name="phaseId" ${completed.length ? '' : 'disabled'}>${completed.map(phase => `<option value="${phase.id}" ${phase.id === restartPhase?.id ? 'selected' : ''}>${escape(phase.name)}</option>`).join('')}</select><p class="hint">That phase and every later phase become pending. Your feedback goes directly to the next worker.</p></div></details><div class="actions"><button class="button primary" type="submit" name="decision" value="accept" ${canAccept ? '' : 'disabled'}>Accept deliverables</button><button class="button" id="review-restart-button" type="submit" name="decision" value="request_changes" ${canRequest ? '' : 'disabled'}>Request changes & restart ${escape(restartPhase?.name || 'work')}</button><button class="text-button" type="button" data-action="ticket" data-id="${ticketId}">Back to ticket</button></div></form></section>${
        ticket.reviews?.length
          ? `<section><h2>Review history</h2>${ticket.reviews
              .toReversed()
              .map(
                review =>
                  `<article class="review-history"><strong>${review.decision === 'accept' ? 'Accepted' : 'Changes requested'} · revision ${review.revision}</strong><p class="hint">${escape(date(review.at))}</p><p class="prewrap">${escape(review.feedback || 'No additional feedback.')}</p>${review.screenshotIds?.length ? `<div class="screenshot-history">${review.screenshotIds.map((id, index) => `<a href="/api/tickets/${ticket.id}/screenshots/${id}" target="_blank" rel="noopener">Screenshot ${index + 1} from this review</a>`).join(' ')}</div>` : ''}</article>`
              )
              .join('')}</section>`
          : ''
      }${older.length ? `<section><details><summary>Outputs from older requirements (${older.length} runs)</summary>${older.map(run => runOutput(run, false)).join('')}</details></section>` : ''}`,
      'DELIVERABLE REVIEW'
    );
    state.dialog.reviewRevision = ticket.revision;
    state.dialog.reviewUpdatedAt = ticket.updatedAt;
  }
  async function previewArtifact(runId, artifactId) {
    const ticketId = state.dialog?.kind === 'deliverable-review' ? state.dialog.key : null;
    if (!ticketId) return;
    selectedArtifact = `${runId}/${artifactId}`;
    $('#artifact-preview').hidden = false;
    $('#artifact-preview-status').textContent = 'Loading saved output…';
    try {
      const data = await api(`/api/runs/${runId}/artifacts/${artifactId}`, undefined, 'GET');
      if (
        state.dialog?.kind !== 'deliverable-review' ||
        state.dialog.key !== ticketId ||
        selectedArtifact !== `${runId}/${artifactId}`
      )
        return;
      const artifact = data.artifact;
      $('#artifact-preview-status').textContent =
        `${artifact.kind === 'diff' ? 'Saved diff' : 'Saved file'}: ${artifact.path}${data.truncated ? ' · preview truncated at 200 KB' : ''}`;
      const text =
        data.text === null
          ? ''
          : artifact.kind === 'diff'
            ? data.text
                .split('\n')
                .map(
                  line =>
                    `<span class="${line.startsWith('+++') || line.startsWith('---') ? 'diff-meta' : line.startsWith('+') ? 'diff-add' : line.startsWith('-') ? 'diff-remove' : line.startsWith('@@') ? 'diff-hunk' : ''}">${escape(line)}\n</span>`
                )
                .join('')
            : escape(data.text);
      $('#artifact-preview-content').innerHTML =
        `${data.text !== null ? `<pre class="review-code" role="region" tabindex="0" aria-label="Saved ${artifact.kind === 'diff' ? 'diff' : 'text file'}"><code>${text}</code></pre>` : data.image ? `<img class="review-image" src="${data.image}" alt="Saved output: ${escape(artifact.path)}">` : '<p class="hint">This file format is available as a download.</p>'}<p class="hint">This snapshot belongs to the run; it does not reread the current project file.</p><a class="button" href="/api/runs/${runId}/artifacts/${artifactId}/download" download>Download saved ${artifact.kind === 'diff' ? 'diff' : 'file'}</a>`;
      $('#artifact-preview').scrollIntoView({ block: 'nearest', behavior: 'instant' });
      $('#artifact-preview-title').focus();
    } catch (error) {
      if ($('#artifact-preview-status'))
        $('#artifact-preview-status').textContent = 'Could not load this saved output.';
      throw error;
    }
  }
  async function handleAction(action, key, button) {
    if (action === 'capture') captureDialog();
    else if (action === 'create-project-from-idea') createProjectDialog(key);
    else if (action === 'convert-capture') convertDialog(key);
    else if (action === 'review') await reviewDialog(key);
    else if (action === 'preview-artifact') await previewArtifact(button.dataset.run, key);
    else return false;
    return true;
  }
  async function handleSubmit(form, values, dialog, submitter) {
    if (form.id === 'capture-form') {
      const capture = await api('/api/captures', values);
      state.workspace = capture.workspace;
      localStorage.setItem('peyton-space', capture.workspace);
      state.view = 'inbox';
      state.projectId = capture.projectId || '';
      await refresh();
      $('#modal').close();
      notify(
        capture.projectId
          ? 'Idea saved to this project’s Inbox. No AI work has started.'
          : 'Idea saved to Inbox. No AI work has started.'
      );
    } else if (form.id === 'idea-project-form') {
      const project = await api(`/api/captures/${dialog.key}/create-project`, values);
      state.workspace = project.workspace;
      localStorage.setItem('peyton-space', project.workspace);
      state.projectId = project.id;
      state.view = 'board';
      await refresh();
      $('#modal').close();
      await planProject(project, values);
    } else if (form.id === 'convert-capture-form') {
      const ticket = await api(`/api/captures/${dialog.key}/convert`, values);
      state.projectId = ticket.projectId;
      await refresh();
      ticketDialog(ticket.id);
      notify('Inbox ticket created. Refine its requirements before starting work.');
    } else if (form.id === 'deliverable-review-form') {
      const decision = submitter.value;
      if (decision === 'request_changes' && !values.feedback.trim()) {
        $('#review-feedback').setCustomValidity('Write the changes you need before requesting another attempt.');
        $('#review-feedback').reportValidity();
        return true;
      }
      const ticket = await api(`/api/tickets/${dialog.key}/review`, {
        ...values,
        decision,
        revision: dialog.reviewRevision,
        expectedUpdatedAt: dialog.reviewUpdatedAt
      });
      await refresh();
      if (decision === 'accept') {
        $('#modal').close();
        state.view = 'board';
        await refresh();
        notify('Deliverables accepted. The ticket is Done.');
      } else {
        ticketDialog(ticket.id);
        const job = state.data.queue.find(j => j.id === ticket.reviews.at(-1).restartQueueId);
        const phase = ticket.phases.find(p => p.id === ticket.reviews.at(-1).phaseId);
        notify(
          `Feedback saved. ${job?.status === 'running' ? `${phase?.name || 'Rework'} is running.` : ['paused', 'awaiting_approval', 'blocked'].includes(job?.status) ? job.reason : `${phase?.name || 'Rework'} is queued using the saved plan.`}`
        );
      }
    } else return false;
    return true;
  }
  function handleChange(event) {
    if (event.target.id === 'review-phase') {
      const phase = event.target.selectedOptions[0]?.textContent || 'work';
      $('#review-restart-button').textContent = `Request changes & restart ${phase}`;
      $('#review-restart-help').textContent =
        `Requesting changes saves your feedback and queues ${phase} using saved assignments and project access; the later phases reopen too. Spending approvals, global pause and genuine blockers still apply. Final acceptance remains yours.`;
    }
    if (event.target.name === 'workspace' && event.target.closest('#capture-form'))
      $('#capture-project').innerHTML = projectOptions(event.target.value, '', 'Decide later');
  }
  function onPoll() {
    if (state.dialog?.kind !== 'deliverable-review') return;
    const ticket = state.data.tickets.find(ticket => ticket.id === state.dialog.key);
    if (!ticket || ticket.updatedAt !== state.dialog.reviewUpdatedAt) {
      $('#review-stale').hidden = false;
      $('#deliverable-review-form')
        .querySelectorAll('button[type="submit"]')
        .forEach(button => {
          button.disabled = true;
        });
    }
  }
  return { reviewDialog, inboxView, handleAction, handleSubmit, handleChange, onPoll };
}
