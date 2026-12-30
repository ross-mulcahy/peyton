import { html } from './html.js';

export function accessQuestions() {
  return html`<div class="field"><label>Who needs to open the app?
    <select name="audience" required><option value="">Choose who needs access</option><option value="local">Just me</option><option value="connected">Other people too</option></select></label></div>
    <div class="field"><label>Where will you use it?
    <select name="device" required><option value="">Choose where</option><option value="local">Only on this computer</option><option value="connected">On another device too</option></select></label></div>`;
}

export function outcomeQuestions() {
  return html`<details><summary>What must never go wrong?</summary>
    <p>Peyton chooses checks from your goal. You can also flag anything especially important.</p>
    <label class="checkbox"><input type="checkbox" name="protectEdits">Lose edits when two windows are open</label>
    <label class="checkbox"><input type="checkbox" name="protectDates">Count the wrong day after midnight</label>
    <label class="checkbox"><input type="checkbox" name="protectRounding">Round a number incorrectly</label>
  </details>`;
}

export function selectedChecks(values) {
  return Object.fromEntries(
    ['protectEdits', 'protectDates', 'protectRounding'].filter(key => values[key] === 'on').map(key => [key, true])
  );
}
