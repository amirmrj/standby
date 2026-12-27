// Themed, accessible pickers for dialogs: listbox (airports, travellers), date and 24-hour time.
// Each field keeps a real form control holding its value (a hidden input, or the time text box), and
// fires a bubbling `change` on it, so form code reads and listens exactly as it did with native fields.
// Open menus are drawn inside the active dialog, never as browser chrome, so they share the app theme.
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const svg = (d) => `<svg aria-hidden="true" viewBox="0 0 24 24"><path d="${d}"/></svg>`;
const CHEVRON = svg('m7 10 5 5 5-5');
const CLOCK = svg('M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M12 7v5l3 2');
const CALENDAR = svg('M4 6h16v14H4zM4 10h16M8 3v5M16 3v5');
const PREV = svg('m15 6-6 6 6 6'), NEXT = svg('m9 6 6 6-6 6');
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
let seq = 0;
const uid = (p) => `${p}-${++seq}`;
/** Scroll a list (not the page) so an option is in view; centred when a menu first opens. */
function reveal(list, el, centre) {
  const top = el.offsetTop, bottom = top + el.offsetHeight;
  if (centre) list.scrollTop = top - (list.clientHeight - el.offsetHeight) / 2;
  else if (top < list.scrollTop) list.scrollTop = top;
  else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
}

// ---- dates (UTC date keys, as the rest of the app uses) -------------------------------------
const toKey = (d) => d.toISOString().slice(0, 10);
const fromKey = (k) => new Date(`${k}T00:00Z`);
const addDays = (k, n) => toKey(new Date(fromKey(k).getTime() + n * 864e5));
export const longDate = (k) => { const d = fromKey(k); return `${DAY_NAMES[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`; };

/** Read typed time: 9, 930, 0930, 9:30, 9.30, 21h05 → HH:mm. Null if it isn't a time. */
export function parseTime(text) {
  const t = String(text ?? '').trim().replace(/[.h ]/i, ':');
  let m = t.match(/^(\d{1,2}):(\d{2})$/) || t.match(/^(\d{1,2})(\d{2})$/);
  if (!m && /^\d{1,2}$/.test(t)) m = [t, t, '00'];
  if (!m) return null;
  const h = Number(m[1]), mi = Number(m[2]);
  if (h > 23 || mi > 59) return null;
  return `${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}`;
}

// ---- markup ---------------------------------------------------------------------------------
/** options: [{ value, label, detail? }] */
export function listboxField({ name, label, value, options, className = '' }) {
  const id = uid(name);
  const cur = options.find((o) => o.value === value) ?? options[0];
  return `<div class="pick ${className}" data-pick="list" data-name="${name}">
    <span class="pick-label" id="${id}-l">${esc(label)}</span>
    <button type="button" class="pick-field" id="${id}-b" aria-haspopup="listbox" aria-expanded="false" aria-labelledby="${id}-l ${id}-b" aria-controls="${id}-lb"><span class="pick-value">${esc(cur.label)}</span>${CHEVRON}</button>
    <input type="hidden" name="${name}" value="${esc(cur.value)}">
    <ul class="pick-pop pick-list" id="${id}-lb" role="listbox" tabindex="-1" aria-labelledby="${id}-l" hidden>${options.map((o, i) => `<li role="option" id="${id}-o${i}" data-value="${esc(o.value)}" aria-selected="${o.value === cur.value}"><span>${esc(o.label)}</span>${o.detail ? `<small>${esc(o.detail)}</small>` : ''}</li>`).join('')}</ul>
  </div>`;
}

export function dateField({ name, label, value, min, max, labelHidden = false }) {
  const id = uid(name);
  return `<div class="pick" data-pick="date" data-name="${name}" data-min="${min}" data-max="${max}">
    <span class="pick-label${labelHidden ? ' vh' : ''}" id="${id}-l">${esc(label)}</span>
    <button type="button" class="pick-field" id="${id}-b" aria-haspopup="dialog" aria-expanded="false" aria-labelledby="${id}-l ${id}-b"><span class="pick-value">${esc(longDate(value))}</span>${CALENDAR}</button>
    <input type="hidden" name="${name}" value="${esc(value)}">
  </div>`;
}

export function timeField({ name, label, value, labelHidden = false }) {
  const id = uid(name);
  return `<div class="pick" data-pick="time" data-name="${name}">
    <span class="pick-label${labelHidden ? ' vh' : ''}" id="${id}-l">${esc(label)}</span>
    <div class="pick-field pick-time">
      <input type="text" name="${name}" value="${esc(value)}" inputmode="numeric" autocomplete="off" spellcheck="false" maxlength="5" placeholder="HH:mm" aria-labelledby="${id}-l" aria-describedby="${id}-h">
      <button type="button" class="pick-icon" aria-label="Choose time" aria-haspopup="dialog" aria-expanded="false">${CLOCK}</button>
    </div>
    <span class="vh" id="${id}-h">24-hour time, for example 09:30</span>
  </div>`;
}

// ---- one open popover at a time, drawn inside the host dialog --------------------------------
let active = null;

function place() {
  if (!active) return;
  const { host, anchor, pop, align } = active;
  const hr = host.getBoundingClientRect();
  // Menus stay within the dialog's scrolling body, so its title and primary action stay visible.
  const br = (host.querySelector('.dlg-body') ?? host).getBoundingClientRect();
  const ar = anchor.getBoundingClientRect();
  const gap = 6, edge = 8;
  const top = Math.max(br.top, 0) + edge, bottom = Math.min(br.bottom, innerHeight) - edge;
  pop.style.maxHeight = '';
  pop.style.minWidth = align === 'end' ? '' : `${Math.round(ar.width)}px`;
  const natural = pop.scrollHeight + 2;
  const below = bottom - ar.bottom - gap, above = ar.top - top - gap;
  const up = natural > below && above > below;
  const h = Math.min(natural, Math.max(120, up ? above : below));
  pop.style.maxHeight = `${Math.round(h)}px`;
  pop.style.setProperty('--pop-h', `${Math.round(h)}px`);
  const w = pop.offsetWidth;
  const want = align === 'end' ? ar.right - w : ar.left;
  const left = Math.min(Math.max(want, hr.left + edge), hr.right - edge - w);
  const y = up ? ar.top - gap - h : ar.bottom + gap;
  pop.style.left = `${Math.round(left - hr.left - host.clientLeft)}px`;
  pop.style.top = `${Math.round(y - hr.top - host.clientTop)}px`;
  pop.dataset.side = up ? 'top' : 'bottom';
}

export function closePopover({ restoreFocus = true } = {}) {
  if (!active) return;
  const a = active;
  active = null;
  a.pop.hidden = true;
  a.trigger.setAttribute('aria-expanded', 'false');
  a.home ? a.home.appendChild(a.pop) : a.pop.remove();
  a.cleanup?.();
  if (restoreFocus) a.trigger.focus({ preventScroll: true });
}
export const popoverOpen = () => Boolean(active);

function openPopover({ host, trigger, anchor, pop, home, focus, cleanup, align }) {
  closePopover({ restoreFocus: false });
  host.appendChild(pop);
  pop.hidden = false;
  trigger.setAttribute('aria-expanded', 'true');
  active = { host, trigger, anchor, pop, home, cleanup, align };
  place();
  focus?.();
}

// ---- behaviour ------------------------------------------------------------------------------
function emit(input, value) {
  input.value = value;
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

function setupList(field, host) {
  const btn = field.querySelector('.pick-field'), input = field.querySelector('input'), list = field.querySelector('.pick-list');
  const items = () => [...list.querySelectorAll('[role=option]')];
  let index = 0;
  const mark = (i, centre = false) => {
    const all = items();
    index = Math.max(0, Math.min(all.length - 1, i));
    all.forEach((o, n) => o.classList.toggle('is-active', n === index));
    list.setAttribute('aria-activedescendant', all[index].id);
    reveal(list, all[index], centre);
  };
  const choose = (i) => {
    const o = items()[i];
    closePopover();
    if (o && o.dataset.value !== input.value) emit(input, o.dataset.value);
  };
  const open = () => openPopover({ host, trigger: btn, anchor: btn, pop: list, home: field, focus: () => { list.focus({ preventScroll: true }); mark(Math.max(0, items().findIndex((o) => o.dataset.value === input.value)), true); } });
  btn.addEventListener('click', () => (active?.pop === list ? closePopover() : open()));
  btn.addEventListener('keydown', (e) => { if (['ArrowDown', 'ArrowUp'].includes(e.key)) { e.preventDefault(); open(); } });
  list.addEventListener('click', (e) => { const o = e.target.closest('[role=option]'); if (o) choose(items().indexOf(o)); });
  list.addEventListener('pointermove', (e) => { const o = e.target.closest('[role=option]'); if (o) mark(items().indexOf(o)); });
  list.addEventListener('keydown', (e) => {
    const n = items().length;
    const keys = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: n - 1, PageDown: index + 5, PageUp: index - 5 };
    if (e.key in keys) { e.preventDefault(); mark(keys[e.key]); }
    else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); choose(index); }
    else if (e.key === 'Tab') closePopover({ restoreFocus: false });
    else if (e.key.length === 1 && /\S/.test(e.key)) {
      const k = e.key.toLowerCase();
      const all = items();
      const hit = [...all.slice(index + 1), ...all.slice(0, index + 1)].find((o) => o.textContent.trim().toLowerCase().startsWith(k));
      if (hit) mark(all.indexOf(hit));
    }
  });
}

function setupDate(field, host) {
  const btn = field.querySelector('.pick-field'), input = field.querySelector('input');
  const min = field.dataset.min, max = field.dataset.max;
  const pop = document.createElement('div');
  pop.className = 'pick-pop pick-cal';
  pop.setAttribute('role', 'dialog');
  pop.setAttribute('aria-label', 'Choose date');
  pop.hidden = true;
  let focusKey = input.value, month = input.value.slice(0, 7);
  const inRange = (k) => (!min || k >= min) && (!max || k <= max);
  function draw() {
    const [y, m] = month.split('-').map(Number);
    const first = `${month}-01`;
    const lead = (fromKey(first).getUTCDay() + 6) % 7; // weeks start on Monday
    const start = addDays(first, -lead);
    const days = Array.from({ length: 42 }, (_, i) => addDays(start, i));
    const rows = [];
    for (let r = 0; r < 6; r++) {
      const week = days.slice(r * 7, r * 7 + 7);
      if (r && week[0].slice(0, 7) !== month) break;
      rows.push(`<tr>${week.map((k) => {
        const out = k.slice(0, 7) !== month, ok = inRange(k);
        return `<td role="gridcell"><button type="button" data-day="${k}" tabindex="${k === focusKey ? 0 : -1}" aria-selected="${k === input.value}" ${ok ? '' : 'aria-disabled="true"'} class="${out ? 'out' : ''}" aria-label="${longDate(k)}">${Number(k.slice(8))}</button></td>`;
      }).join('')}</tr>`);
    }
    const prevOk = !min || addDays(first, -1) >= min.slice(0, 7) + '-01';
    const nextKey = toKey(new Date(Date.UTC(y, m, 1)));
    const nextOk = !max || nextKey <= max;
    pop.innerHTML = `<div class="cal-head"><button type="button" class="cal-nav" data-nav="-1" aria-label="Previous month" ${prevOk ? '' : 'disabled'}>${PREV}</button><span aria-live="polite">${MONTHS_LONG[m - 1]} ${y}</span><button type="button" class="cal-nav" data-nav="1" aria-label="Next month" ${nextOk ? '' : 'disabled'}>${NEXT}</button></div>
      <table role="grid" aria-label="${MONTHS_LONG[m - 1]} ${y}"><thead><tr>${WEEKDAYS.map((d) => `<th scope="col" abbr="${d}">${d.slice(0, 2)}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table>`;
  }
  const focusDay = () => pop.querySelector(`[data-day="${focusKey}"]`)?.focus({ preventScroll: true });
  const go = (k) => {
    if (min && k < min) k = min;
    if (max && k > max) k = max;
    focusKey = k;
    if (k.slice(0, 7) !== month) { month = k.slice(0, 7); draw(); place(); }
    else pop.querySelectorAll('[data-day]').forEach((b) => { b.tabIndex = b.dataset.day === k ? 0 : -1; });
    focusDay();
  };
  const choose = (k) => {
    if (!inRange(k)) return;
    closePopover();
    btn.querySelector('.pick-value').textContent = longDate(k);
    if (k !== input.value) emit(input, k);
  };
  const open = () => {
    focusKey = inRange(input.value) ? input.value : (min ?? input.value);
    month = focusKey.slice(0, 7);
    draw();
    openPopover({ host, trigger: btn, anchor: btn, pop, focus: focusDay });
  };
  btn.addEventListener('click', () => (active?.pop === pop ? closePopover() : open()));
  btn.addEventListener('keydown', (e) => { if (['ArrowDown', 'ArrowUp'].includes(e.key)) { e.preventDefault(); open(); } });
  pop.addEventListener('click', (e) => {
    const nav = e.target.closest('[data-nav]');
    if (nav) {
      const [y, m] = month.split('-').map(Number);
      month = toKey(new Date(Date.UTC(y, m - 1 + Number(nav.dataset.nav), 1))).slice(0, 7);
      draw(); place();
      pop.querySelector(`[data-nav="${nav.dataset.nav}"]`)?.focus();
      return;
    }
    const day = e.target.closest('[data-day]');
    if (day) choose(day.dataset.day);
  });
  pop.addEventListener('keydown', (e) => {
    if (!e.target.dataset.day) { if (e.key === 'Tab' && !pop.contains(document.activeElement)) closePopover({ restoreFocus: false }); return; }
    const k = focusKey, dow = (fromKey(k).getUTCDay() + 6) % 7;
    const shiftMonth = (n) => { const d = fromKey(k); return toKey(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, Math.min(d.getUTCDate(), 28)))); };
    const keys = { ArrowLeft: addDays(k, -1), ArrowRight: addDays(k, 1), ArrowUp: addDays(k, -7), ArrowDown: addDays(k, 7), Home: addDays(k, -dow), End: addDays(k, 6 - dow), PageUp: shiftMonth(-1), PageDown: shiftMonth(1) };
    if (e.key in keys) { e.preventDefault(); go(keys[e.key]); }
    else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); choose(k); }
  });
  pop.addEventListener('focusout', (e) => { if (active?.pop === pop && e.relatedTarget && !pop.contains(e.relatedTarget) && e.relatedTarget !== btn) closePopover({ restoreFocus: false }); });
}

function setupTime(field, host, { onInvalid } = {}) {
  const box = field.querySelector('.pick-time'), input = box.querySelector('input'), btn = box.querySelector('.pick-icon');
  const minutes = Array.from({ length: 12 }, (_, i) => String(i * 5).padStart(2, '0'));
  const hours = Array.from({ length: 24 }, (_, i) => String(i).padStart(2, '0'));
  const pop = document.createElement('div');
  pop.className = 'pick-pop pick-clock';
  pop.setAttribute('role', 'dialog');
  pop.setAttribute('aria-label', 'Choose time, 24-hour');
  pop.hidden = true;
  const id = uid('time');
  let col = 0, idx = [0, 0], cols = [hours, minutes];
  const value = () => parseTime(input.value) ?? '00:00';
  function draw() {
    const [h, m] = value().split(':');
    cols = [hours, minutes.includes(m) ? minutes : [...minutes, m].sort()];
    idx = [cols[0].indexOf(h), cols[1].indexOf(m)];
    pop.innerHTML = `<div class="clock-cols">${['Hour', 'Minute'].map((name, c) => `<ul role="listbox" tabindex="-1" aria-label="${name}" id="${id}-${c}" data-col="${c}">${cols[c].map((v, i) => `<li role="option" id="${id}-${c}-${i}" data-v="${v}" aria-selected="${i === idx[c]}">${v}</li>`).join('')}</ul>`).join('<span class="clock-sep" aria-hidden="true">:</span>')}</div>`;
  }
  const lists = () => [...pop.querySelectorAll('[role=listbox]')];
  function mark(c, i, { focus = true, centre = false } = {}) {
    col = c;
    idx[c] = Math.max(0, Math.min(cols[c].length - 1, i));
    const ul = lists()[c];
    ul.querySelectorAll('[role=option]').forEach((o, n) => o.classList.toggle('is-active', n === idx[c]));
    const el = ul.children[idx[c]];
    ul.setAttribute('aria-activedescendant', el.id);
    reveal(ul, el, centre);
    if (focus) ul.focus({ preventScroll: true });
  }
  function select(c, i, closeAfter) {
    const [h, m] = value().split(':');
    const next = c === 0 ? `${cols[0][i]}:${m}` : `${h}:${cols[1][i]}`;
    lists()[c].querySelectorAll('[role=option]').forEach((o, n) => o.setAttribute('aria-selected', String(n === i)));
    input.dataset.last = next;
    if (next !== input.value) emit(input, next);
    input.removeAttribute('aria-invalid');
    if (closeAfter) closePopover();
    else mark(c, i);
  }
  const open = () => {
    draw();
    openPopover({ host, trigger: btn, anchor: box, pop, align: 'end', focus: () => { mark(1, idx[1], { focus: false, centre: true }); mark(0, idx[0], { centre: true }); } });
  };
  btn.addEventListener('click', () => (active?.pop === pop ? closePopover() : open()));
  pop.addEventListener('click', (e) => {
    const o = e.target.closest('[role=option]');
    if (!o) return;
    const c = Number(o.parentElement.dataset.col);
    select(c, [...o.parentElement.children].indexOf(o), c === 1);
  });
  pop.addEventListener('keydown', (e) => {
    const n = cols[col].length;
    const keys = { ArrowDown: idx[col] + 1, ArrowUp: idx[col] - 1, Home: 0, End: n - 1, PageDown: idx[col] + 4, PageUp: idx[col] - 4 };
    if (e.key in keys) { e.preventDefault(); mark(col, keys[e.key]); }
    else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') { e.preventDefault(); mark(e.key === 'ArrowRight' ? 1 : 0, idx[e.key === 'ArrowRight' ? 1 : 0]); }
    else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); select(col, idx[col], col === 1); if (col === 0) mark(1, idx[1]); }
    else if (e.key === 'Tab') {
      e.preventDefault();
      const to = col + (e.shiftKey ? -1 : 1);
      if (to < 0 || to > 1) closePopover(); else mark(to, idx[to]);
    }
    else if (/^\d$/.test(e.key)) {
      // Typing digits in the open menu jumps within the column, as in the text box.
      const hit = cols[col].findIndex((v) => v.startsWith(e.key));
      if (hit >= 0) mark(col, hit);
    }
  });
  // Keyboard entry in the text box: 0930, 9:30 and 9.30 all become 09:30.
  const commit = () => {
    const t = parseTime(input.value);
    if (t) { input.removeAttribute('aria-invalid'); if (t !== input.value || input.dataset.last !== t) { input.dataset.last = t; emit(input, t); } return true; }
    input.setAttribute('aria-invalid', 'true');
    onInvalid?.('Enter a 24-hour time such as 09:30.');
    return false;
  };
  input.dataset.last = input.value;
  input.addEventListener('blur', () => { if (input.value !== input.dataset.last) commit(); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); commit(); }
    if (e.key === 'ArrowDown' && e.altKey) { e.preventDefault(); open(); }
  });
}

/** Wire every picker inside root. host: the dialog the menus are drawn in. */
export function enhancePickers(root, host, opts = {}) {
  for (const f of root.querySelectorAll('[data-pick]')) {
    if (f.dataset.ready) continue;
    f.dataset.ready = '1';
    if (f.dataset.pick === 'list') setupList(f, host);
    if (f.dataset.pick === 'date') setupDate(f, host);
    if (f.dataset.pick === 'time') setupTime(f, host, opts);
  }
  if (!host.dataset.pickers) {
    host.dataset.pickers = '1';
    // Outside presses close the menu; Escape closes only the menu, never the dialog under it.
    host.addEventListener('pointerdown', (e) => {
      if (active && !active.pop.contains(e.target) && !active.trigger.contains(e.target)) closePopover({ restoreFocus: false });
    });
    host.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && active) { e.preventDefault(); e.stopPropagation(); closePopover(); }
    }, true);
    host.addEventListener('cancel', (e) => { if (active) { e.preventDefault(); closePopover(); } });
    host.addEventListener('close', () => closePopover({ restoreFocus: false }));
    host.addEventListener('scroll', (e) => { if (active && !active.pop.contains(e.target)) place(); }, true);
    addEventListener('resize', () => place());
  }
}
