import { html } from './html.js';

const date = at => new Date(at).toLocaleString();
const short = hash => hash?.slice(0, 9);
const button = (id, action, text) =>
  html`<button class="button" type="button" data-action="source-${action}" data-id="${id}">${text}</button>`;

export function sourceView(project, status) {
  const { remote, heads, history, holds, paused, pending, error, integration } = status;
  const url = remote ? 'https://github.com/' + remote.fullName : '';
  const branches = Object.keys(heads).filter(ref => ref.startsWith('peyton/'));
  const ready =
    project.folderAccess?.mode === 'read-write' && project.path && project.folderAccess.path === project.path;
  if (!ready)
    return html`<p>Set a project folder with read and write access in Project context before enabling source control.</p>`;
  return html`<div class="source-panel">
    <section class="panel"><div class="toolbar"><h2>${!remote ? 'Local history' : paused ? 'Private sync paused' : pending || error ? 'Sync pending' : 'Synced privately'}</h2>${button(project.id, 'view', 'Refresh')}</div>
    ${remote && html`<p><a href="${url}" target="_blank" rel="noopener noreferrer">${remote.fullName} ↗</a></p>`}
    ${status.pendingRefs?.length > 0 && html`<p>${status.pendingRefs.length} pending branches ${status.syncAttemptAt && '· Last attempt ' + date(status.syncAttemptAt)}</p>`}${status.syncedAt && html`<p class="hint">Last push · ${date(status.syncedAt)}</p>`}
    ${error && html`<p class="notice" role="alert">${error}</p>`}
    ${Object.entries(holds).map(([name, reason]) => html`<p class="notice">${name} · ${reason}</p>`)}
    <div class="actions">${button(project.id, 'sync', remote && !paused ? 'Sync now' : 'Save checkpoint')}${remote && button(project.id, paused ? 'resume' : 'pause', paused ? 'Resume sync' : 'Pause sync')}</div>
    <p class="hint">Peyton saves project source and separate ticket branches. Private sync sends scanned source history automatically, including failed attempts. Personal workspace records, email files, credentials and generated builds are excluded.</p>
    ${!remote && html`<form id="source-connect" class="field"><label for="source-owner">GitHub username signed in on this Mac</label><input id="source-owner" name="owner" required maxlength="39" autocomplete="off"><p>Creates a new private repository named <strong>${status.name}</strong> for <code>${project.path}</code>. This authorises automatic pushes for this project only.</p><button class="button primary" type="submit">Create private repository &amp; sync</button></form>`}
    </section>
    ${
      history.length > 0 &&
      html`<section class="panel"><h2>Branches</h2>
      <p>Stable · <code>main ${short(heads.main)}</code> · Development · <code>${short(heads.development)}</code></p>
      <p>Project folder · <code>workspace ${short(heads.workspace)}</code></p>
      <p class="hint">${integration?.message || 'Main and development start at the initial checkpoint. L4 promotes verified work after local integration checks pass.'}</p>
      ${branches.length > 0 && html`<details><summary>Ticket branches · ${branches.length}</summary>${branches.map(ref => html`<p>PT-${ref.slice(10, 15).toUpperCase()} · <code>${short(heads[ref])}</code></p>`)}</details>`}</section>
    <section class="panel"><h2>Recent history</h2><p class="hint">Restore replaces tracked project source with the selected snapshot, including deletions. It records a new workspace commit. Ticket status, untracked data and stable history stay separate.</p>
    ${history.map(
      item => html`<article class="home-item"><strong>${item.subject}</strong><p class="hint">${date(item.at)} · ${remote ? html`<a href="${url}/commit/${item.sha}" target="_blank" rel="noopener noreferrer">${short(item.sha)}</a>` : short(item.sha)}</p>
    ${item.sha === heads.workspace ? html`<span class="badge neutral">Current folder</span>` : html`<details><summary>Restore source…</summary><p>Replace the project’s tracked source with ${short(item.sha)}? This can remove newer files.</p>${button(item.sha, 'restore', 'Confirm restore')}</details>`}</article>`
    )}
    </section>`
    }</div>`;
}

export function createSourceUI({ state, api, openDialog, notify }) {
  let current;
  async function show(id, body) {
    const project = state.data.projects.find(p => p.id === id && p.workspace === state.workspace);
    if (!project) throw Error('Project unavailable.');
    const status = await api('/api/projects/' + id + '/source-control', body, body ? 'POST' : 'GET');
    current = { status, project };
    openDialog('source-control', id, 'Source control', String(sourceView(project, status)), project.name);
    if (body?.action === 'restore') notify('Project source restored. Run checks before using this version.');
  }
  async function handle(action, key) {
    if (action === 'source-view') await show(key);
    else if (action === 'source-restore' && state.dialog?.kind === 'source-control') {
      const { heads } = current.status;
      await show(current.project.id, {
        action: 'restore',
        sha: key,
        expected: heads.workspace,
        expectedMain: heads.main
      });
    } else if (['source-sync', 'source-pause', 'source-resume'].includes(action))
      await show(key, { action: action.slice(7) });
    else return false;
    return true;
  }
  async function submit(form, values) {
    if (form.id !== 'source-connect') return false;
    const { project, status } = current;
    await show(project.id, { action: 'connect', owner: values.owner.trim(), name: status.name, path: project.path });
    return true;
  }
  return { handle, submit };
}
