import { randomBytes } from 'node:crypto';

// Prefer the add/edit steps the owner has already approved. Never replay a
// delete, a session switch, or an arbitrary click against the saved copy.
const saveAction = /^(?:add|save|create|store|update|submit)\b/i;
const textField =
  'textarea:visible:enabled:not([readonly]),input:is(:not([type]),[type="text"]):visible:enabled:not([readonly])';
async function plan(page, tasks) {
  for (const task of tasks) {
    const index = task.steps.findIndex(s => s.action === 'click');
    if (index < 1) continue;
    const inputs = task.steps.slice(0, index);
    if (!inputs.every(s => ['fill', 'select', 'check', 'uncheck'].includes(s.action))) continue;
    const button = page.getByTestId(task.steps[index].testId);
    if ((await button.count()) !== 1 || !(await button.isVisible())) continue;
    const label = (await button.innerText()).trim();
    if (!saveAction.test(label) && !saveAction.test(task.steps[index].testId)) continue;
    if (/\b(?:remove|delete|clear|discard|reset|erase|archive)\b/i.test(label)) continue;
    for (const input of inputs.filter(s => s.action === 'fill' && s.value.trim())) {
      const field = page.getByTestId(input.testId).and(page.locator(textField));
      if ((await field.count()) === 1) return { field, button, inputs, input };
    }
  }
  // Older releases may have no examples or test IDs. Only exercise an
  // unambiguous single-field form in the offline, throwaway browser.
  const field = page.locator(textField),
    button = page.getByRole('button', { name: saveAction });
  if ((await field.count()) === 1 && (await button.count()) === 1) return { field, button, inputs: [], input: null };
}

export async function trySave(page, tasks, start) {
  const action = await plan(page, tasks);
  if (!action) return false;
  const { field, button, inputs, input } = action;
  const before = await field.inputValue();
  const after = input && input.value !== before ? input.value : 'Trial ' + randomBytes(4).toString('hex');
  // A prefilled edit is allowed to change exactly its original value.
  // Neither it nor the page text is ever copied to the report.
  start({ before, after });
  if (!input) await field.fill(after);
  for (const step of inputs) {
    const target = page.getByTestId(step.testId);
    if (step.action === 'fill') await target.fill(step === input ? after : step.value);
    else if (step.action === 'select') await target.selectOption(step.value);
    else await target.setChecked(step.action === 'check');
  }
  await button.click();
  return true;
}
