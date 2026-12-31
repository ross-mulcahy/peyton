import { html } from './html.js';

export function restorePanel(site) {
  const point = site?.restorePoint;
  if (!point || site.stopped) return '';
  const choices = [point, point.alternate].filter(Boolean);
  if (
    choices.some(
      p =>
        site.active !== (p.dataOnly ? p.release : p.replacement) ||
        site.previous !== (p.dataOnly ? p.replacement : p.release)
    )
  )
    return '';
  return html`${choices.map(choice => restoreChoice(site, choice))}`;
}

function restoreChoice(site, point) {
  const date = new Date(point.at).toLocaleString();
  const action = point.dataOnly
    ? point.undo
      ? 'Undo data restore'
      : 'Restore saved data'
    : point.undo
      ? 'Return to the newer version and saves'
      : 'Restore app and saved data';
  const title = point.retained
    ? point.undo
      ? 'Undo restore from the extra copy'
      : point.at > point.retainedAt
        ? 'Restore the extra copy of your saves'
        : 'Recover saves from before the failed update'
    : point.dataOnly
      ? action
      : point.undo
        ? 'Undo restore'
        : 'Restore a previous version';
  const detail = point.retained
    ? `Keep the current app and replace its saves with the copy from ${date}. Peyton will keep the saves you have now in its place so you can reverse this change. This extra copy stays on this Mac until you delete it.`
    : point.dataOnly
      ? `Keep the working app and bring back the saves from ${date}. Peyton will keep the current saves until the next update.`
      : `Reopen the app and its saved data from ${date}. Peyton will keep a copy of today’s version and saves until the next update.`;
  const identity = html`<input type="hidden" name="restoreId" value="${point.id}"><input type="hidden" name="updatedAt" value="${site.updatedAt}">`;
  return html`<details><summary>${title}</summary>
    <p>${detail} Peyton will close the app. Unsaved edits will be lost.</p>
    <form data-site="${site.projectId}"><input type="hidden" name="action" value="restore">${identity}<button type="submit" class="button">${action}</button></form>
    ${
      point.retained &&
      html`<details><summary>Delete extra copy</summary>
      <form data-site="${site.projectId}"><input type="hidden" name="action" value="dismissRecovery">${identity}
        <label><input type="checkbox" name="confirmDismiss" value="yes" required> Permanently delete the extra copy from ${date}. My current app and saves will stay as they are.</label>
        <button type="submit" class="button">Delete extra copy</button>
      </form>
    </details>`
    }
  </details>`;
}
