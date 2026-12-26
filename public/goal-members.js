import { html } from './html.js';

export const sharingDetails =
  'Invited members can read the entire current state and all active and archived records. Viewers have read-only access. Editors can also change shared data. Only the owner can access the three previous state snapshots.';

function date(value) {
  return Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString() : '';
}

export function hostedHealth(cloud) {
  const health = cloud.health;
  const status =
    health?.status === 'healthy'
      ? 'Healthy'
      : health?.status === 'degraded'
        ? 'Degraded'
        : health?.status === 'unavailable'
          ? 'Unavailable'
          : 'Awaiting the first automatic check';
  const checked = date(health?.checkedAt) || date(cloud.checkedAt);
  const failures = health?.failures;
  return html`<p><strong>Hosted app health · ${status}</strong>${checked && ' · Last checked ' + checked}${Number.isInteger(failures) && failures > 0 && ' · ' + failures + (failures === 1 ? ' failed check' : ' failed checks')}</p>
    <p class="hint">Peyton checks the hosted app automatically while open.</p>`;
}

function panel(list) {
  const full = list.members.length >= list.limit;
  return html`<p>${sharingDetails}</p>
    <h3>Members · ${list.members.length} of ${list.limit}</h3>
    ${
      list.members.length
        ? html`<ul>${list.members.map(
            member => html`<li><strong>${member.name}</strong> · ${member.role} · ${member.status} · ${date(member.expiresAt)}
       <button class="text-button" type="button" data-action="goal-member-revoke" data-id="${member.id}" aria-label="Revoke access for ${member.name}">Revoke</button></li>`
          )}</ul>`
        : html`<p>No members yet.</p>`
    }
    <p class="hint">Revoking access ends the session or cancels an unused invitation. Revoke and invite again to change a role or renew access.</p>
    ${
      full
        ? html`<p class="notice">All slots are in use. Revoke a member before creating another invitation.</p>`
        : html`<form id="goal-member-form" autocomplete="off">
      <div class="field"><label for="member-name">Member name</label><input id="member-name" name="name" required maxlength="64" autocomplete="off"></div>
      <div class="field"><label for="member-role">Access</label><select id="member-role" name="role"><option value="viewer">Viewer · read only</option><option value="editor">Editor · read and edit</option></select></div>
      <p class="hint">Peyton creates a one-use link valid for 10 minutes. Share it privately. Peyton sends nothing. Sessions last up to 30 days.</p>
      <button class="button primary" type="submit">Create invitation link</button></form>`
    }
    <div class="field" id="invite-result" hidden>
      <label for="invite-link">Private invitation link</label>
      <input id="invite-link" type="text" readonly autocomplete="off" spellcheck="false" aria-describedby="invite-help">
      <p id="invite-help" class="hint">Copy this link now and share it only with the intended member. Anyone with the link can redeem it once within 10 minutes. Closing this window hides the link.</p>
    </div>`;
}

export function createGoalMembers({ state, api, openDialog, modal, currentRelease }) {
  let active;
  function clearLink() {
    if (!active) return;
    clearTimeout(active.timer);
    if (active.field) {
      active.field.value = '';
      active.field = null;
      const result = active.root.querySelector('#invite-result');
      if (result) result.hidden = true;
    }
  }
  function forget() {
    clearLink();
    if (active) active.root.innerHTML = '';
    active = null;
  }
  function check() {
    if (!active) return;
    const project = state.data.projects.find(p => p.id === active.key && p.goalProject);
    const cloud = currentRelease(project);
    if (
      !modal.open ||
      state.dialog !== active.dialog ||
      state.view !== active.view ||
      cloud?.protocol !== 2 ||
      cloud.versionId !== active.version ||
      cloud.url !== active.url
    ) {
      const current = modal.open && state.dialog === active.dialog;
      forget();
      if (current) modal.close();
    }
  }
  modal?.addEventListener?.('close', check);
  globalThis.addEventListener?.('pagehide', forget);
  globalThis.addEventListener?.('popstate', forget);
  globalThis.addEventListener?.('hashchange', forget);

  function showLink(list, url, member) {
    const prefix = new URL('/_peyton', list.url).href + '#';
    const remaining = Math.min(600000, Date.parse(member.expiresAt) - Date.now());
    if (
      typeof url !== 'string' ||
      !url.startsWith(prefix) ||
      !/^[0-9a-f]{64}$/.test(url.slice(prefix.length)) ||
      !(remaining > 0)
    )
      throw Error('Invitation could not be verified. Revoke it before inviting again.');
    // Keep the secret out of state, markup, form submissions and notifications.
    list.field = list.root.querySelector('#invite-link');
    list.field.value = url;
    list.root.querySelector('#invite-result').hidden = false;
    list.field.focus();
    list.field.select();
    list.timer = setTimeout(() => {
      if (list === active) clearLink();
    }, remaining);
  }

  async function change(action, fields = {}) {
    const list = active;
    if (!list || list.busy) return;
    list.busy = true;
    clearLink();
    try {
      let response;
      try {
        response = await api('/api/goals/' + list.key + '/release', {
          workspace: 'personal',
          action,
          expectedVersion: list.version,
          ...fields
        });
      } catch {
        check();
        if (list !== active) return;
        if (action === 'members') list.root.innerHTML = '';
        throw Error('Member access could not be confirmed. Reopen Manage members to check the latest list.');
      }
      check();
      if (list !== active) return;
      if (action === 'members') {
        list.members = [...response.members];
        list.limit = response.limit;
      } else if (action === 'invite') {
        list.members.push(response.member);
      } else {
        if (response.ok !== true) throw Error('Revocation could not be confirmed.');
        list.members = list.members.filter(member => member.id !== fields.memberId);
      }
      list.root.innerHTML = String(panel(list));
      if (action === 'invite') showLink(list, response.url, response.member);
    } finally {
      list.busy = false;
    }
  }

  async function handle(action, key) {
    check();
    if (action === 'goal-members') {
      const project = state.data.projects.find(p => p.id === key && p.goalProject);
      const cloud = currentRelease(project);
      if (cloud?.protocol !== 2) throw Error('Refresh the current hosted release.');
      forget();
      openDialog(
        action,
        key,
        'Manage members',
        String(html`<section id="goal-members"><p role="status">Loading members…</p></section>`),
        project.name
      );
      active = {
        key,
        version: cloud.versionId,
        url: cloud.url,
        view: state.view,
        dialog: state.dialog,
        root: modal.querySelector('#goal-members')
      };
      await change('members');
      return true;
    }
    if (action === 'goal-member-revoke') {
      if (!active?.members?.some(member => member.id === key)) throw Error('Refresh the member list.');
      await change('revoke', { memberId: key });
      return true;
    }
    if (active) forget();
    return false;
  }

  async function submit(form, values, dialog) {
    if (form.id !== 'goal-member-form') return false;
    check();
    if (
      !active ||
      active.key !== dialog.key ||
      dialog.kind !== 'goal-members' ||
      active.root.querySelector('#goal-member-form') !== form ||
      active.members.length >= active.limit
    )
      throw Error('Refresh the member list.');
    const name = values.name?.trim();
    if (!name || name.length > 64 || !['viewer', 'editor'].includes(values.role))
      throw Error('Enter a member name and choose viewer or editor access.');
    await change('invite', { name, role: values.role });
    return true;
  }
  return { handle, submit, check };
}
