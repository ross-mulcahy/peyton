// Compare the text on both releases without scrolling the page or firing
// app handlers. A notice may be inside several independently scrolling
// panels. Only count text a person could bring into view.
export function readNotices(page) {
  return page.evaluate(() => {
    const { document, window } = globalThis;
    const region = '[role=status],[role=alert],[aria-live]:not([aria-live=off])';
    const ignored = 'script,style,option,textarea,button,a,[role=button],[hidden],[aria-hidden=true]';
    // Track the possible positions of a line through each scroll range.
    // A clipped container can only narrow those positions. Fixed content
    // cannot be moved by scrolling its ancestors.
    function reachable(node, line) {
      if (!line.width || !line.height) return false;
      const x = { low: line.left, high: line.left, size: line.width };
      const y = { low: line.top, high: line.top, size: line.height };
      function clip(axis, start, size, offset = 0, distance = 0) {
        axis.low = Math.max(start, axis.low + offset - distance);
        axis.high = Math.min(start + size - axis.size, axis.high + offset);
        return size > 0 && axis.low <= axis.high + 1;
      }
      for (let parent = node; parent; parent = parent.parentElement) {
        const style = window.getComputedStyle(parent);
        if (style.clipPath !== 'none' || style.clip !== 'auto') return false;
        if (parent === node && /^rgba\(.+,\s*0\)$/.test(style.webkitTextFillColor || style.color)) return false;
        const root = parent === document.scrollingElement;
        // A body scroll lock is propagated to the viewport when the
        // document element uses its default overflow.
        const overflow = root && style.overflow === 'visible' ? window.getComputedStyle(document.body) : style;
        const box = parent.getBoundingClientRect();
        function fit(axis, mode, start, size, scroll, total) {
          if (!root && mode === 'visible') return true;
          if (mode === 'clip' || mode === 'hidden') return clip(axis, start, size);
          return clip(axis, start, size, scroll, Math.max(0, total - size));
        }
        if (
          !fit(
            x,
            overflow.overflowX,
            root ? 0 : box.left + parent.clientLeft,
            root ? window.innerWidth : parent.clientWidth,
            parent.scrollLeft,
            parent.scrollWidth
          ) ||
          !fit(
            y,
            overflow.overflowY,
            root ? 0 : box.top + parent.clientTop,
            root ? window.innerHeight : parent.clientHeight,
            parent.scrollTop,
            parent.scrollHeight
          )
        )
          return false;
        if (root || style.position === 'fixed') break;
      }
      return clip(x, 0, window.innerWidth) && clip(y, 0, window.innerHeight);
    }
    const messages = new Map();
    const walker = document.createTreeWalker(document.body, window.NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    while (walker.nextNode()) {
      const text = walker.currentNode;
      const node = text.parentElement;
      if (!text.textContent.trim() || !node || node.closest(ignored)) continue;
      const explicit = node.closest(region);
      const item = node.closest('li,tr,[role=row],[role=listitem],label,nav,time');
      if (item && !item.contains(explicit)) continue;
      if (!explicit && (node.childElementCount || !node.matches('p,div,span,small,output'))) continue;
      if (!node.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
      range.selectNodeContents(text);
      const lines = Array.from(range.getClientRects());
      if (!lines.length || !lines.every(line => reachable(node, line))) continue;
      const notice = explicit ?? node;
      if (!messages.has(notice)) messages.set(notice, []);
      messages.get(notice).push(text.textContent.trim());
    }
    return [...messages.values()].map(parts => parts.join(' '));
  });
}

// Runs inside the disposable context before the app. A successful fetch or
// a revision lookup says nothing about whether the candidate can use the
// saved fields. Matched values are for the host's private comparison only.
// Never include them, the DOM or app errors in test evidence.
export function observeReads({ name, state, collections, salt }) {
  const { document, window } = globalThis;
  const remaining = new Set(collections),
    emptyReads = new Set();
  const savedText = new Set(),
    labels = new Map(),
    seen = new Set();
  const collect = value => {
    if (value && typeof value === 'object') {
      // Link a visible title to its source fields only when unambiguous.
      // Hidden notes and other fields never enter the comparison.
      const title = value.title ?? value.name ?? value.label ?? value.text ?? value.task ?? value.reminder;
      if (typeof title === 'string') {
        const key = title.trim(),
          done = value.done ?? value.completed ?? value.finished,
          due = value.due ?? value.date ?? value.day ?? value.dueDate;
        labels.set(
          key,
          labels.has(key)
            ? null
            : { done: typeof done === 'boolean' ? done : null, due: typeof due === 'string' ? due.trim() : null }
        );
      }
      return Object.values(value).forEach(collect);
    }
    if (value === null || !String(value).trim()) return;
    const text = String(value).trim();
    savedText.add(text);
  };
  if (state) remaining.add('/state');
  let unsafe = false,
    hasContent = false,
    before;
  const visible = (node, scrollable = false) => {
    if (!node.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    const box = node.getBoundingClientRect();
    // Clicking a control near the end of a long list scrolls its earlier
    // rows out of the viewport. Keep their positions aligned with the
    // control inventory if scrolling back would bring them into view.
    let bottom = box.bottom;
    if (scrollable && bottom <= 0) {
      for (let parent = node; parent && bottom <= 0; parent = parent.parentElement) {
        const style = window.getComputedStyle(parent);
        if (style.position === 'fixed') break;
        if (parent !== node && (parent === document.scrollingElement || /^(auto|scroll)$/.test(style.overflowY)))
          bottom += parent.scrollTop;
      }
    }
    return (
      box.width > 0 &&
      box.height > 0 &&
      box.right > 0 &&
      bottom > 0 &&
      (box.top < window.innerHeight ||
        (scrollable &&
          window.getComputedStyle(node).position !== 'fixed' &&
          box.top < document.documentElement.scrollHeight)) &&
      box.left < window.innerWidth
    );
  };
  // Keep the DOM order and the enclosing item. A checked box is a
  // property of its own row, not another occurrence of the word "on".
  function screen() {
    const body = document.body;
    if (!body) return [];
    const walker = document.createTreeWalker(body, window.NodeFilter.SHOW_TEXT | window.NodeFilter.SHOW_ELEMENT);
    const lines = [];
    while (walker.nextNode()) {
      const current = walker.currentNode;
      const element = current instanceof window.Element ? current : current.parentElement;
      if (!element || element.closest('script,style,option,textarea *')) continue;
      const control =
        current === element &&
        (element instanceof window.HTMLInputElement ||
          element instanceof window.HTMLSelectElement ||
          element instanceof window.HTMLTextAreaElement);
      if (!control && (current === element || !current.textContent.trim() || element.matches('textarea'))) continue;
      if (!visible(element, true)) continue;
      const row = element.closest('li,tr,article,[role="row"],[role="listitem"],[data-record-id]') ?? body;
      const kind = control ? element.type : '';
      const choice =
        element instanceof window.HTMLInputElement && ['checkbox', 'radio'].includes(kind)
          ? String(element.checked)
          : element instanceof window.HTMLSelectElement
            ? JSON.stringify(Array.from(element.selectedOptions, option => option.value))
            : null;
      const text = (control ? element.value : current.textContent).trim();
      lines.push({ row, text, kind, choice });
    }
    return lines;
  }
  const signature = lines => JSON.stringify(lines.map(({ text, kind, choice }) => [text, kind, choice]));
  window.addEventListener('securitypolicyviolation', () => {
    unsafe = true;
  });
  // Offline browser routing covers HTTP. Disable independent transports
  // as well, including WebRTC's non-HTTP connection setup.
  for (const key of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'WebTransport'])
    Object.defineProperty(window, key, { value: undefined });

  const watch = (row, group) => {
    if (row?.archived || !row?.data || typeof row.data !== 'object') return;
    const id = group + '/' + (row.id ?? '');
    if (!seen.has(id)) {
      seen.add(id);
      collect(row.data);
    }
    if (!remaining.has(group)) return;
    const fields = Object.keys(row.data);
    const target = fields.length ? row.data : row;
    for (const key of fields.length ? fields : ['data']) {
      const value = target[key];
      const assign = next =>
        Object.defineProperty(target, key, { value: next, configurable: true, enumerable: true, writable: true });
      Object.defineProperty(target, key, {
        enumerable: true,
        configurable: true,
        get() {
          if (remaining.delete(group)) before ??= signature(screen());
          // A stored note can itself contain a failure message,
          // and an empty collection is valid.
          hasContent ||=
            value && typeof value === 'object'
              ? Object.keys(value).length > 0
              : typeof value === 'string'
                ? !!value.trim()
                : !!value;
          if (Object.getOwnPropertyDescriptor(target, key)?.configurable) assign(value);
          return value;
        },
        set: assign
      });
    }
  };
  const consume = (data, path) => {
    if (path === '/api/state') watch(data, '/state');
    else if (path?.startsWith('/api/records/')) {
      const group = path.split('/')[3];
      if (Array.isArray(data?.items)) {
        if (!data.items.length) emptyReads.add(group);
        for (const row of data.items) watch(row, group);
      } else watch(data, group);
    }
    return data;
  };
  const json = Response.prototype.json;
  Response.prototype.json = async function () {
    const data = await json.call(this);
    if (this.ok && this.url) consume(data, new URL(this.url).pathname);
    return data;
  };
  const text = Response.prototype.text;
  const waiting = new Map();
  Response.prototype.text = async function () {
    const body = await text.call(this);
    if (this.ok && this.url) waiting.set(body, new URL(this.url).pathname);
    return body;
  };
  const parse = JSON.parse;
  JSON.parse = function (input, reviver) {
    const data = parse(input, reviver);
    const path = waiting.get(input);
    waiting.delete(input);
    return consume(data, path);
  };
  // Match whole saved values, longest first, once per rendered occurrence.
  // Mask them before looking for actual failure messages. A reminder can
  // itself contain "NaN" or start with "Error:" and have a date beside it.
  const hash = async value => {
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(salt + JSON.stringify(value)));
    return Array.from(new Uint8Array(bytes)).join('.');
  };
  Object.defineProperty(window, name, {
    value: async (savedValues = [], emptyCollection = undefined) => {
      // Only after a verified archive of the final item may an actual
      // empty response stand in for reading the missing record.
      if (emptyCollection && emptyReads.has(emptyCollection)) remaining.delete(emptyCollection);
      if (unsafe || remaining.size || !document.body || document.body.matches('[role="alert"]')) return false;
      const current = screen();
      if (!current.length || signature(current) === before) return false;
      if (Array.from(document.querySelectorAll('[aria-invalid="true"]')).some(node => visible(node, true)))
        return false;
      const forms = new Map();
      for (const value of savedText) {
        const variants = [value.toUpperCase(), value.toLowerCase()];
        if (/^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)$/i.test(value))
          variants.push(value.slice(0, 3));
        for (const variant of variants) {
          if (savedText.has(variant)) continue;
          forms.set(variant, forms.has(variant) && forms.get(variant) !== value ? null : value);
        }
      }
      const words = [...savedText, ...forms.keys()]
        .sort((a, b) => b.length - a.length)
        .map(word => word.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&'));
      const pattern =
        words.length && new RegExp('(?<![\\p{L}\\p{N}_])(?:' + words.join('|') + ')(?![\\p{L}\\p{N}_])', 'gu');
      const adjacent = words.length && new RegExp(words.join('|'), 'gu');
      const groups = new Map();
      for (const { row, text, kind, choice } of current) {
        if (!groups.has(row)) groups.set(row, { words: [], controls: [], canonical: [] });
        const group = groups.get(row);
        if (choice !== null) group.controls.push([kind, choice]);
        if (!text || ['checkbox', 'radio'].includes(kind)) continue;
        const match = word => {
          group.words.push(word);
          group.canonical.push(forms.get(word) ?? word);
          return '#';
        };
        let line = pattern ? text.replace(pattern, match) : text;
        // Adjacent fields without separators must account for the whole line.
        if (line === text && adjacent && !text.replace(adjacent, '')) line = text.replace(adjacent, match);
        if (
          /^(?:loading(?:[ .…]*$|\b.*(?:failed|error))|error(?:$|[:.!]| (?:loading|reading|opening|restoring)\b)|(?:cannot|unable to|could not|failed to) (?:load|open|read|restore)\b)/i.test(
            line
          ) ||
          (hasContent &&
            (/^no saved data(?: found| available)?[.!]?$/i.test(line) ||
              (!savedValues.some(value => typeof value === 'string' && value && text.includes(value)) &&
                /\b(?:undefined|NaN)\b|\[object Object\]/i.test(line))))
        )
          return false;
      }
      const rows = await Promise.all(
        [...groups]
          .filter(([, g]) => g.canonical.length || g.controls.length)
          .map(async ([row, g]) => {
            const titles = g.canonical.filter(word => labels.has(word));
            const title = titles.length === 1 ? titles[0] : null;
            const source = labels.get(title);
            return {
              item: row !== document.body,
              words: g.words,
              checks: g.controls.filter(([kind]) => kind === 'checkbox').map(([, value]) => value === 'true'),
              selections: g.controls.filter(([kind]) => kind.startsWith('select')).map(([, value]) => parse(value)),
              title: title ? g.canonical.indexOf(title) : -1,
              due: source?.due ? g.canonical.indexOf(source.due) : -1,
              done: source?.done ?? null,
              canonicalWords: g.canonical,
              controls: await hash(g.controls)
            };
          })
      );
      return {
        rows,
        // Only for local collision trials. The display comparison and
        // durable approval use the visible rows, never this collection.
        titles: [...labels.keys()].filter(Boolean),
        screen: await hash(signature(current)),
        hasContent: !!hasContent,
        sawSave: savedValues.length > 0 && savedValues.every(value => savedText.has(value))
      };
    }
  });
}
