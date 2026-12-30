import { html } from './html.js';
import { customerTasks } from './customer-examples.js';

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
  const lastDay = item.steps?.findLastIndex(s => s.action === 'nextDay');
  const inputs = item.steps
    ? item.steps
        .map((s, i) =>
          s.action === 'nextDay'
            ? i === lastDay
              ? 'Next day at 17:00'
              : 'Next day at 08:00'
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
  return html`<li><strong>${item.task}</strong>${inputs && html`<p>${lastDay >= 0 && 'Start at 08:00 → '}${inputs}</p>`}<p>Expected result · ${result}</p></li>`;
}

export function approvalPanel(row) {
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
