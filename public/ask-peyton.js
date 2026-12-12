import { html } from './html.js';

// Ask Peyton: a small chat panel that answers questions about a project from Peyton's own records.
// It lives outside the re-rendered views so a half-typed question survives the board refreshing. Links in
// answers only open tickets; nothing here changes any state except the conversation itself.
export function createAskPeyton({ state, api, modal }) {
  let panel = null,
    busy = false,
    turns = [],
    allowanceUsd = 0.25,
    loadedFor = '',
    error = '';

  const ticketCode = ticket => `PT-${ticket.id.slice(0, 5).toUpperCase()}`;
  // What the question is about: the open ticket, else the selected project, else the only project here.
  function scope() {
    const ticket =
      state.dialog?.kind === 'ticket' && state.dialog.key
        ? state.data.tickets.find(t => t.id === state.dialog.key)
        : null;
    const here = state.data.projects.filter(p => p.workspace === state.workspace);
    const project =
      (ticket && state.data.projects.find(p => p.id === ticket.projectId)) ||
      here.find(p => p.id === state.projectId) ||
      (here.length === 1 ? here[0] : null);
    return { project, ticket };
  }
  const cost = usd => (!usd ? 'no API cost' : usd < 0.01 ? 'under 1¢' : `$${usd.toFixed(2)}`);

  function render() {
    if (!panel) return;
    const { project, ticket } = scope();
    const examples = ticket
      ? ['What do you need from me on this ticket?', 'Why is it stuck?']
      : ['What do you need from me?', 'Which ticket should I review first?'];
    panel.innerHTML = html`<header class="ask-header">
        <h2 id="ask-title">Ask Peyton</h2>
        <button type="button" class="close-button" data-ask="close" aria-label="Close Ask Peyton">×</button>
      </header>
      ${
        project
          ? html`<p class="hint">About ${project.name}${ticket ? html` · ${ticketCode(ticket)} ${ticket.title}` : ''}</p>
              <ol class="ask-turns" aria-live="polite">
                ${turns.map(
                  turn =>
                    html`<li class="ask-turn ${turn.role}">
                      <p class="prewrap">${turn.text}</p>
                      ${
                        turn.links?.length
                          ? html`<div class="actions">${turn.links
                              .filter(link => link.ticketId)
                              .map(
                                link =>
                                  html`<button type="button" class="button" data-action="${link.kind === 'review' ? 'review' : 'ticket'}" data-id="${link.ticketId}">${link.kind === 'review' ? 'Review' : 'Open'} ${link.title || link.code}</button>`
                              )}</div>`
                          : ''
                      }
                      ${turn.role === 'peyton' ? html`<p class="hint">${turn.provider === 'codex' ? 'Codex' : turn.provider === 'openrouter' ? 'OpenRouter' : 'DeepSeek'} · ${cost(turn.costUsd)}</p>` : ''}
                    </li>`
                )}
              </ol>
              ${
                !turns.length
                  ? html`<div class="actions">${examples.map(text => html`<button type="button" class="text-button" data-ask="example">${text}</button>`)}</div>`
                  : ''
              }
              <form data-ask="form" aria-labelledby="ask-title">
                <label class="visually-hidden" for="ask-question">Your question</label>
                <textarea id="ask-question" name="question" rows="2" maxlength="2000" required placeholder="Ask about tickets or what Peyton needs from you" ${busy ? 'disabled' : ''}></textarea>
                ${error ? html`<p class="error" role="alert">${error}</p>` : ''}
                <div class="form-footer">
                  <span class="hint">Answers come from Peyton’s records and can’t change anything. Paid answers stay within $${allowanceUsd.toFixed(2)} per project per day, otherwise Codex answers at no API cost.</span>
                  <button class="button primary" type="submit" ${busy ? 'disabled' : ''}>${busy ? 'Thinking…' : 'Ask'}</button>
                </div>
              </form>
              ${turns.length ? html`<button type="button" class="text-button" data-ask="clear">Clear conversation</button>` : ''}`
          : html`<p>Open a project or a ticket first, then ask about it.</p>`
      }`;
  }
  async function load() {
    const { project } = scope();
    if (!project || loadedFor === project.id) return render();
    const result = await api(`/api/projects/${project.id}/chat`, undefined, 'GET');
    turns = result.turns;
    allowanceUsd = result.allowanceUsd;
    loadedFor = project.id;
    render();
  }
  function place() {
    const parent = modal.open ? modal : document.body;
    if (panel.parentElement !== parent) parent.append(panel);
  }
  async function open() {
    if (!panel) {
      panel = document.createElement('aside');
      panel.id = 'ask-peyton';
      panel.className = 'ask-panel';
      panel.setAttribute('aria-labelledby', 'ask-title');
      panel.addEventListener('click', onClick);
      panel.addEventListener('submit', onSubmit);
      modal.addEventListener('close', () => panel?.isConnected && close());
    }
    error = '';
    place();
    panel.hidden = false;
    render();
    try {
      await load();
    } catch (caught) {
      error = caught.message;
      render();
    }
    panel.querySelector('#ask-question')?.focus();
  }
  function close() {
    if (panel) panel.hidden = true;
  }
  async function ask(question) {
    const { project, ticket } = scope();
    if (!project || busy || !question.trim()) return;
    busy = true;
    error = '';
    turns = [...turns, { role: 'owner', text: question }];
    render();
    try {
      const result = await api(`/api/projects/${project.id}/chat`, { question, ticketId: ticket?.id });
      turns = result.turns;
      allowanceUsd = result.allowanceUsd;
      loadedFor = project.id;
    } catch (caught) {
      turns = turns.slice(0, -1);
      error = caught.message;
    }
    busy = false;
    render();
    const box = panel.querySelector('#ask-question');
    if (box && error) box.value = question;
    box?.focus();
  }
  async function onClick(event) {
    const target = event.target.closest('[data-ask]');
    if (!target) return;
    if (target.dataset.ask === 'close') close();
    else if (target.dataset.ask === 'example') ask(target.textContent);
    else if (target.dataset.ask === 'clear') {
      const { project } = scope();
      const result = await api(`/api/projects/${project.id}/chat/clear`, {});
      turns = result.turns;
      render();
    }
  }
  function onSubmit(event) {
    if (event.target.dataset.ask !== 'form') return;
    event.preventDefault();
    event.stopPropagation();
    ask(new FormData(event.target).get('question')?.toString() ?? '');
  }
  // Called after the app re-renders: keep the panel above whatever is open and follow a project change.
  function sync() {
    if (!panel || panel.hidden) return;
    place();
    const { project } = scope();
    if (project && project.id !== loadedFor && !busy) load().catch(() => {});
  }
  function launcher() {
    return html`<button type="button" class="ask-launcher" data-action="ask-peyton" aria-haspopup="dialog">Ask Peyton</button>`;
  }
  return { open, close, sync, launcher };
}
