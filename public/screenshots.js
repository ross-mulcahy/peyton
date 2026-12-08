export function createScreenshotUI({ state, $, escape, api, refresh, notify, ticketDialog, reviewDialog }) {
  const pending = new WeakMap();
  const imageURL = (ticketId, id) => `/api/tickets/${ticketId}/screenshots/${id}`;
  function markup(ticket, { review = false } = {}) {
    const active = (ticket.screenshots ?? []).filter(s => !s.removedAt),
      picked = active.slice(-3).map(s => s.id);
    return `<section class="ticket-screenshots"><h2>Screenshots from you</h2><p class="hint">Add what you see and describe the problem or app build. The newest three active screenshots accompany future Codex runs. DeepSeek receives captions only. Uploading starts no AI work. Remove private information before adding a screenshot.</p>${active.length ? `<div class="screenshot-grid">${active.map(s => `<figure><a href="${imageURL(ticket.id, s.id)}" target="_blank" rel="noopener"><img loading="lazy" src="${imageURL(ticket.id, s.id)}" alt="${escape(s.caption || s.filename)}" width="${s.width}" height="${s.height}"></a><figcaption><strong>${escape(s.filename)}</strong><p>${escape(s.caption)}</p><p class="hint">${picked.includes(s.id) ? 'Included in future Codex runs' : 'Saved · newer screenshots take priority'}</p><button class="text-button" type="button" data-action="remove-screenshot" data-id="${s.id}" data-ticket="${ticket.id}" data-review="${review}">Remove from ticket</button></figcaption></figure>`).join('')}</div>` : '<p class="hint">No screenshots attached.</p>'}<details ${active.length ? '' : 'open'}><summary>Add a screenshot</summary><form data-form="screenshot" data-ticket="${ticket.id}" data-review="${review}" action="/api/tickets/${ticket.id}/screenshots" method="post" aria-label="Attach screenshot"><div class="screenshot-drop" data-screenshot-zone tabindex="0" role="group" aria-label="Screenshot selection area"><div class="field"><label for="screenshot-file">Choose a screenshot</label><input id="screenshot-file" name="file" type="file" accept="image/png,image/jpeg,image/webp" aria-describedby="screenshot-help"></div><p id="screenshot-help" class="hint">Or focus this area and paste an image; you can also drop one here. PNG, JPEG or WebP, up to 20 MiB before resizing. Saved as PNG up to 2 MiB. Six active screenshots and 8 MiB total per ticket, including removed history.</p><div data-screenshot-preview hidden><img alt="Selected screenshot preview" class="screenshot-preview"><p data-screenshot-filename class="hint"></p></div></div><div class="field"><label for="screenshot-caption">What should Peyton notice? (optional)</label><textarea id="screenshot-caption" name="caption" maxlength="1000" rows="2" placeholder="For example: Build 45 — the table is cut off on the right."></textarea></div><p data-screenshot-status role="status" class="hint"></p><button class="button" type="submit">Attach screenshot</button></form></details></section>`;
  }
  async function select(form, file) {
    if (!file || !['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 20 * 1024 * 1024)
      throw Error('Choose a PNG, JPEG or WebP image up to 20 MiB.');
    const token = {};
    pending.set(form, token);
    const url = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(Error('Could not read this screenshot. Choose it again.'));
        reader.readAsDataURL(file);
      }),
      image = new Image();
    try {
      image.src = url;
      await image.decode();
      if (!image.naturalWidth || !image.naturalHeight || image.naturalWidth * image.naturalHeight > 32000000)
        throw Error('Choose a screenshot up to 32 megapixels.');
      let scale = Math.min(1, 2560 / Math.max(image.naturalWidth, image.naturalHeight)),
        data;
      const canvas = document.createElement('canvas'),
        ctx = canvas.getContext('2d');
      do {
        canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
        canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
        ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
        data = canvas.toDataURL('image/png');
        if (data.length <= Math.ceil((2 * 1024 * 1024) / 3) * 4 + 30) break;
        scale *= 0.8;
      } while (canvas.width > 640 && canvas.height > 400);
      if (data.length > Math.ceil((2 * 1024 * 1024) / 3) * 4 + 30)
        throw Error('Screenshot is too large after resizing. Crop it and try again.');
      if (pending.get(form) !== token || !form.isConnected) return;
      pending.set(form, { data: data.split(',')[1], filename: file.name || 'Pasted screenshot.png' });
      const preview = form.querySelector('[data-screenshot-preview]');
      preview.hidden = false;
      preview.querySelector('img').src = data;
      form.querySelector('[data-screenshot-filename]').textContent =
        `${file.name || 'Pasted screenshot'} · saved at ${canvas.width} × ${canvas.height}`;
      form.querySelector('[data-screenshot-status]').textContent =
        'Ready to attach. Review the preview before uploading.';
    } finally {
      image.src = '';
    }
  }
  function report(form, error) {
    form.querySelector('[data-screenshot-status]').textContent = error.message;
  }
  function handleChange(event) {
    const input = event.target.closest('input[type="file"]');
    if (input?.form?.dataset.form === 'screenshot' && input.files[0])
      select(input.form, input.files[0]).catch(e => report(input.form, e));
  }
  function handlePaste(event) {
    const zone = event.target.closest('[data-screenshot-zone]');
    if (!zone) return;
    const file = [...(event.clipboardData?.items ?? [])]
      .find(i => i.kind === 'file' && i.type.startsWith('image/'))
      ?.getAsFile();
    if (file) {
      event.preventDefault();
      select(zone.closest('form'), file).catch(e => report(zone.closest('form'), e));
    }
  }
  function handleDrop(event) {
    const zone = event.target.closest('[data-screenshot-zone]');
    if (!zone) return;
    event.preventDefault();
    const file = event.dataTransfer?.files[0];
    if (file) select(zone.closest('form'), file).catch(e => report(zone.closest('form'), e));
  }
  async function render(ticketId, review) {
    await refresh();
    if (review) await reviewDialog(ticketId);
    else ticketDialog(ticketId);
  }
  async function handleSubmit(form, values) {
    if (form.dataset.form !== 'screenshot') return false;
    const file = pending.get(form);
    if (!file?.data) throw Error('Choose or paste a screenshot and wait for its preview first.');
    form.querySelector('[data-screenshot-status]').textContent = 'Saving screenshot…';
    await api(form.action.replace(location.origin, ''), { ...file, caption: values.caption || '' });
    await render(form.dataset.ticket, form.dataset.review === 'true');
    notify('Screenshot attached. It will accompany future Codex runs; no AI call was started.');
    return true;
  }
  async function handleAction(action, id, button) {
    if (action !== 'remove-screenshot') return false;
    await api(imageURL(button.dataset.ticket, id), {}, 'DELETE');
    await render(button.dataset.ticket, button.dataset.review === 'true');
    notify('Screenshot removed from future runs. Historical review evidence is preserved.');
    return true;
  }
  return { markup, handleSubmit, handleAction, handleChange, handlePaste, handleDrop };
}
