export function createTrashUI({ state, $, escape, api, openDialog, refresh, notify }) {
  const names = { projects: 'project', tickets: 'ticket', captures: 'idea', runs: 'run record' };
  const countText = counts =>
    Object.entries(counts)
      .filter(([, count]) => count)
      .map(([kind, count]) => `${count} ${names[kind]}${count === 1 ? '' : 's'}`)
      .join(', ');
  function view() {
    const groups = (state.data.trash ?? []).filter(group => group.workspace === state.workspace);
    return `<div class="page-heading"><div><p class="eyebrow">${state.workspace.toUpperCase()} TRASH</p><h1 id="page-title" tabindex="-1">Trash</h1><p>${groups.length} groups · Deleted items stay here until you restore them. Nothing is automatically erased.</p></div></div><p class="notice">Project folders, iCloud idea files, and existing backups are unaffected. Trash and its saved run outputs are included in full backups. Restore a parent project before restoring separately deleted tickets or ideas inside it.</p>${groups.length ? `<div class="row-list">${groups.map(group => `<article class="list-row"><div><span class="badge neutral">${escape(names[group.kind])}</span><h2>${escape(group.title)}</h2><p>${escape(countText(group.counts))}</p><p class="hint">Deleted ${escape(new Date(group.createdAt).toLocaleString())}</p></div><button class="button" type="button" data-action="restore-trash" data-id="${group.id}" ${state.data.active ? 'disabled' : ''}>Restore</button></article>`).join('')}</div>` : '<div class="empty-state"><h2>Trash is empty.</h2><p>Deleted projects, ideas, tickets, and run records will appear here.</p></div>'}`;
  }
  async function confirm(kind, key) {
    const preview = await api(`/api/trash/preview/${kind}/${key}`, undefined, 'GET');
    openDialog(
      'trash-confirm',
      key,
      `Delete this ${names[kind]}?`,
      `<p class="prewrap"><strong>${escape(preview.title)}</strong></p><p>This moves ${escape(countText(preview.counts))} to Trash. You can restore the group later.</p>${kind === 'captures' ? '<p class="hint">An already-created ticket stays available. The original iCloud receipt is retained, so replaying the source file will not recreate this idea.</p>' : kind === 'runs' ? '<p class="hint">This hides the run record and its outputs from history. Ticket phase progress, questions, and review decisions remain unchanged.</p>' : '<p class="hint">Linked ideas and saved run history listed above move with this item. Project files, iCloud source files, and existing backups stay in place.</p>'}${preview.busy ? '<p class="notice">Finish or cancel active work before deleting.</p>' : ''}${preview.dependents.length ? `<p class="error">Other tickets depend on this work. Open them and remove the dependency before deleting:</p><ul>${preview.dependents.map(ticket => `<li><button class="text-button" type="button" data-action="ticket" data-id="${ticket.id}">${escape(ticket.title)}</button></li>`).join('')}</ul>` : ''}<form id="trash-confirm-form" action="/api/${kind}/${key}" method="post"><div class="form-footer"><button class="button" type="button" data-action="close" autofocus>Cancel</button><button class="button danger" type="submit" ${preview.busy || preview.dependents.length ? 'disabled' : ''}>Move to Trash</button></div></form>`,
      'DELETE · RECOVERABLE'
    );
    state.dialog.deleteKind = kind;
    state.dialog.deleteFingerprint = preview.fingerprint;
  }
  async function handleAction(action, key, button) {
    if (action === 'delete-item') {
      await confirm(button.dataset.kind, key);
      return true;
    }
    if (action !== 'restore-trash') return false;
    button.disabled = true;
    await api(`/api/trash/${key}/restore`, {});
    await refresh();
    notify('Items restored. Nothing started automatically.');
    return true;
  }
  async function handleSubmit(form, values, dialog) {
    if (form.id !== 'trash-confirm-form') return false;
    await api(`/api/${dialog.deleteKind}/${dialog.key}`, { fingerprint: dialog.deleteFingerprint }, 'DELETE');
    $('#modal').close();
    state.view = 'trash';
    await refresh();
    notify('Moved to Trash. You can restore it here.');
    return true;
  }
  return { view, handleAction, handleSubmit };
}
