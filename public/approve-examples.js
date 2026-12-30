import { html } from './html.js';
import { customerTasks, calendarMinutes } from './customer-examples.js';

function readable(value) {
  if (Array.isArray(value)) return value.map(readable).join(', ');
  if (value && typeof value === 'object')
    return Object.entries(value)
      .map(([field, item]) => field.replace(/([a-z])([A-Z])/g, '$1 $2') + ' ' + readable(item))
      .join(', ');
  return typeof value === 'string' ? '“' + value + '”' : String(value);
}

function example(item) {
  const special = {
    secondSession: 'Use the second editor',
    firstSession: 'Return to the first editor',
    reload: 'Reopen the page'
  };
  let days = item.steps?.filter(s => s.action === 'nextDay').length;
  const hour = screen => new Date(calendarMinutes(days, screen) * 60000).toISOString().slice(11, 16);
  const start = days
    ? 'Dublin time in July on desktop and across the October clock change on mobile, starting at ' +
      hour('desktop') +
      ' → '
    : '';
  function advance() {
    days--;
    return 'Next day at ' + hour('desktop') + (days ? '' : ' on desktop and ' + hour('mobile') + ' on mobile');
  }
  const inputs = item.steps
    ? item.steps
        .map(s =>
          s.action === 'nextDay'
            ? advance()
            : (special[s.action] ?? (['fill', 'select'].includes(s.action) ? readable(s.value) : ''))
        )
        .filter(Boolean)
        .join(' → ')
    : readable(JSON.parse(item.args));
  const result = item.steps
    ? item.steps.at(-1).value
    : item.throws
      ? 'Reject the invalid input'
      : readable(JSON.parse(item.expected));
  return html`<li><strong>${item.task}</strong>${inputs && html`<p>${start}${inputs}</p>`}<p>Expected result · ${result}</p></li>`;
}

export function approvalPanel(row) {
  if (row.status === 'awaiting_display' && row.displayReview) {
    const change = row.displayReview;
    return html`<section class="notice">
      <strong>Is this how you want the update to look?</strong>
      <p>${displaySummary(change)}</p>
      <p>Your current app is still live. Review the saved items privately on this computer before approving. If the comparison has expired, Peyton will check it again.</p>
      <button type="button" class="button primary" data-action="review-display" data-id="${row.id}">Compare saved items</button>
      ${keepCurrent(row)}
    </section>`;
  }
  if (row.status !== 'awaiting_examples') return '';
  const suite = row.moduleExamples ?? customerTasks(row);
  return html`<section class="notice">
    <strong>Is this what you want?</strong>
    <p>${row.product ? 'Only you can open this app on this computer. The phone preview checks the layout only.' : 'Peyton will test a separate copy. Your original files will stay in place.'}</p>
    <ol>${suite.map(example)}</ol>
    <p>These checks stay with your project. To change the proposal, cancel this request and describe what you want instead.</p>
    <form data-objective="${row.projectId}"><input type="hidden" name="approveExamples" value="${row.id}"><input type="hidden" name="proposal" value="${row.proposal}"><button type="submit" class="button primary">Approve examples and start building</button></form>
    <form data-objective="${row.projectId}"><input type="hidden" name="cancel" value="${row.id}"><button type="submit" class="button">Cancel this request</button></form>
  </section>`;
}

function keepCurrent(row) {
  return html`<form data-objective="${row.projectId}"><input type="hidden" name="cancel" value="${row.id}"><input type="hidden" name="updatedAt" value="${row.updatedAt}"><input type="hidden" name="proposal" value="${row.displayReview.proposal}"><button type="submit" class="button">Keep the current version</button></form>`;
}

export function displayComparison(row, comparison) {
  const list = rows =>
    rows.length
      ? html`<ol>${rows.map(
          item =>
            html`<li class="prewrap"><bdi>${item.words.join(' · ')}</bdi>${item.checks.map(
              checked => html`<span> · ${checked ? 'Ticked' : 'Unticked'}</span>`
            )}</li>`
        )}</ol>`
      : html`<p>No matching saved items shown.</p>`;
  return html`<p class="prewrap">${row.brief}</p>
    <p>Peyton tried the update on a separate copy. Only matching saved values are shown here. Item details stay out of project history.</p>
    ${row.displayReview.uncertain && html`<p class="notice">The list shows weekdays without dates. Peyton could not check which week they belong to. Check the hidden items carefully.</p>`}
    ${comparison.removed.length > 0 && html`<h2>Hidden in the update</h2>${list(comparison.removed)}`}
    <h2>Current version</h2>${comparison.before ? list(comparison.before) : html`<p>Peyton could not read the previous screen.</p>`}
    <h2>Proposed update</h2>${list(comparison.after)}
    <p>Approve only if this matches your request. Peyton will check your saved data again before switching.</p>
    <form data-objective="${row.projectId}"><input type="hidden" name="approveDisplay" value="${row.id}"><input type="hidden" name="updatedAt" value="${row.updatedAt}"><input type="hidden" name="proposal" value="${row.displayReview.proposal}"><input type="hidden" name="receipt" value="${comparison.receipt}"><button type="submit" class="button primary">Approve this display change</button></form>
    ${keepCurrent(row)}`;
}

export function displaySummary(change) {
  if (change.kind === 'baseline')
    return 'Peyton could not compare the current screen. The update showed ' + change.after + ' matching saved values.';
  if (change.kind === 'order') return 'The update shows the same saved items in a different order.';
  const reason =
    change.kind === 'filter'
      ? 'The update hides some saved items.'
      : 'The update changes how some saved values are written.';
  return (
    reason +
    ' Peyton matched ' +
    change.before +
    ' saved values on the current screen and ' +
    change.after +
    ' in the update.'
  );
}
