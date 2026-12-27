// Standby in the Night Flight design. The interface only reads state and calls actions:
// the engine, harness, guided planner, timeline and atomic booking checks own every decision.
import './styles.css';
import nightUrl from './assets/night.jpg?url';

import { AIRPORTS, ENDPOINTS, MAX_PARTY, destinationsFor, normaliseTrip, sameTrip, worldFor, addDays, formatDateKey } from '../shared/scenario.js';
import { evaluate, fmt, normaliseConstraints, constraintsKey } from '../shared/engine.js';
import { runAgent, describeChange, LIMITS } from '../shared/harness.js';
import { createGuidedPolicy } from '../shared/guided.js';
import { newHistory, reduce, summarise, worldOf } from '../shared/timeline.js';
import * as A from '../shared/actions.js';
import { createTicketPlayer, LAST_FRAME } from './ticket/rive-player.js';
import { TicketDirector } from './ticket/director.js';
import { createNightGlobe } from './globe/night-globe.js';
import { listboxField, dateField, timeField, enhancePickers, TIME_RE } from './ui/pickers.js';
import {
  viewOf, ticketSnapshot, routeCards, allRoutes, itinerary, activeOptionId, bookingLabels, recommendation,
  money, people, partyWord, forGroup, city, duration,
} from './view/itinerary.js';

const $ = (s, r = document) => (s.startsWith('#') && !s.includes(' ') ? document.getElementById(s.slice(1)) : r.querySelector(s));
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const KEY = 'standby-nightflight-v2';
const motionQuery = matchMedia('(prefers-reduced-motion: reduce)');
const TESTING = new URLSearchParams(location.search).has('test');
const cancelledOf = (w) => w.flightById[w.cancelledId];
const originalPath = (w) => w.original.map((id) => [w.flightById[id].from, w.flightById[id].to]);
const fallbackHub = (w) => w.flightById[w.fallback[0]].to;
const deadlineText = (c) => (c.arriveBy === '23:59' ? `any time ${formatDateKey(c.arriveByDate)}` : `${c.arriveBy} ${formatDateKey(c.arriveByDate)}`);

/** A route-aware example request: a little later than the current deadline, with a hub from this trip. */
function exampleFor(w, c) {
  const [h, m] = c.arriveBy.split(':').map(Number);
  const later = Math.min(23, h + 2);
  const when = later === 12 && m === 0 ? 'noon' : `${String(later).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  const hub = w.hubs.includes('DXB') ? 'DXB' : w.hubs[0];
  if (w.pax === 1) return `I can arrive by ${when} now, but avoid ${city(hub)}.`;
  return `We can arrive by ${when} now, but keep us together and avoid ${city(hub)}.`;
}

// ---- icons (from the approved design) ------------------------------------------------
const SHAPES = {
  edit: 'M3 7h5m4 0h9M3 17h9m4 0h5M12 7a2 2 0 1 1-4 0 2 2 0 0 1 4 0M16 17a2 2 0 1 1-4 0 2 2 0 0 1 4 0',
  sound: 'M3 9h4l5-4v14l-5-4H3zM15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13',
  quiet: 'M3 9h4l5-4v14l-5-4H3zm13 .5 5 5m0-5-5 5',
  info: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 11v5M12 8h.01',
  warn: 'M10 4Q12 .5 14 4L22 18Q23.5 21 20 21H4Q.5 21 2 18ZM12 9v5m0 3h.01',
  shield: 'M12 2l8 3v6q0 7-8 11-8-4-8-11V5ZM8 12l3 3 5-6',
  pencil: 'M4.5 19.5h4l11-11-4-4-11 11zM14 6l4 4',
  swap: 'M7 4 3 8l4 4M3 8h14M17 20l4-4-4-4M21 16H7',
  check: 'm5 12 4 4 10-10', plus: 'M4 12h16M12 4v16', minus: 'M4 12h16',
  focus: 'M20 12a8 8 0 1 1-16 0 8 8 0 1 1 16 0M12 2v4m0 12v4M2 12h4m12 0h4M12 12h.01',
  x: 'M6 6l12 12M18 6 6 18', arrow: 'M2 12h20m-8-8 8 8-8 8', right: 'M5 12h14m-6-6 6 6-6 6',
  print: 'M5 9V3h14v6M5 17H2V9h20v8h-3M6 13h12v8H6zM17 11h1',
  spark: 'M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9zM19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z',
};
const ico = (k) => `<svg aria-hidden="true" viewBox="0 0 24 24"><path d="${SHAPES[k]}"/></svg>`;
document.querySelectorAll('[data-i]').forEach((e) => { e.innerHTML = ico(e.dataset.i); });
// The route pencil is the bare SVG: no wrapper element adds line-box space beside it.
document.querySelectorAll('[data-svg]').forEach((e) => { e.outerHTML = ico(e.dataset.svg).replace('<svg ', '<svg class="pen" width="16" height="16" '); });

// ---- store ---------------------------------------------------------------------------
const store = {
  history: null,
  view: null, // null = latest step
  mode: 'guided',
  live: { checked: false, available: false, reason: 'Checking whether live AI is running…', model: '' },
  failNextLive: false,
  replaying: false,
  approving: false,
  lastLiveFailure: null,
  reviewWanted: false,
};
const ui = { passenger: 0, muted: false, showOriginal: false, lastActive: undefined, firstRender: true, lastNav: null, modal: null };

function load() {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) || 'null');
    if (saved?.history?.version === 2) Object.assign(store, { history: saved.history, mode: saved.mode ?? 'guided' });
    if (typeof saved?.muted === 'boolean') ui.muted = saved.muted;
  } catch { /* storage blocked: start fresh */ }
  if (!store.history) store.history = newHistory();
}
function persist() {
  try { localStorage.setItem(KEY, JSON.stringify({ history: store.history, mode: store.mode, muted: ui.muted })); } catch { /* storage full or blocked */ }
}

function current() {
  const b = A.branchOf(store.history);
  const total = b.events.length;
  const idx = store.view == null ? total - 1 : Math.min(store.view, total - 1);
  return { b, total, idx, atLatest: idx === total - 1 && !store.replaying, state: reduce(b.events, idx) };
}

/** Apply a change; at an earlier checkpoint it starts a new branch there. */
function mutate(fn, { allowAtCheckpoint = true } = {}) {
  if (store.replaying) return null;
  const now = Date.now();
  let h = store.history;
  const { idx } = current();
  const latest = idx === A.branchOf(h).events.length - 1;
  if (!latest) {
    if (!allowAtCheckpoint) { toast('Go back to the latest step to do that, or change a limit to start a branch here.'); return null; }
    const r = A.atCheckpoint(h, idx, now);
    if (r.blocked) { toast(r.blocked); return null; }
    h = r.h;
    if (r.forked) toast(`Started ${A.branchOf(h).label} from step ${idx + 1}. The original history is kept.`);
  }
  store.view = null;
  const res = fn(h, now);
  store.history = res.h ?? res;
  persist();
  render();
  return res;
}

// ---- agent (unchanged behaviour: guided policy in the browser, live through the Worker) ----
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const uid = () => Math.random().toString(36).slice(2, 10);

async function ask({ text = '', event = null, reason = '' } = {}) {
  const mode = store.mode;
  const turnId = uid();
  store.lastLiveFailure = null;
  const r = mutate((h, now) => A.startTurn(h, { turnId, mode, text, reason }, now));
  if (!r) return;
  if (mode === 'live') await runLive(turnId, text, event);
  else await runGuided(turnId, text, event);
}

function record(fn) {
  const res = fn(store.history, Date.now());
  if (res.stale) {
    store.history = A.noteStale(store.history, Date.now());
    persist(); render();
    return false;
  }
  store.history = res.h;
  persist(); render();
  return true;
}

async function runGuided(turnId, text, event) {
  const ctx = A.agentContext(store.history);
  const w = worldFor(ctx.trip);
  const outcome = await runAgent({ w, policy: createGuidedPolicy(text, w), text, confirmed: ctx.confirmed, seats: ctx.fullSeats, withdrawn: ctx.withdrawn, event, source: 'rules' });
  for (const entry of outcome.trail) {
    await sleep(motionQuery.matches ? 0 : 280); // paced so the steps can be followed; no AI involved
    if (!record((h, now) => A.recordTrail(h, turnId, 'guided', entry, now))) return;
  }
  await sleep(motionQuery.matches ? 0 : 200);
  record((h, now) => A.recordOutcome(h, turnId, 'guided', { ...outcome, trail: undefined }, now));
}

async function runLive(turnId, text, event) {
  const ctx = A.agentContext(store.history);
  const fail = (errorKind, error) => {
    store.lastLiveFailure = { errorKind, error, text, event };
    record((h, now) => A.recordOutcome(h, turnId, 'live', { status: 'model_error', errorKind, error }, now));
  };
  if (store.failNextLive) {
    store.failNextLive = false;
    await sleep(300);
    return fail('quota', 'Test control: the free Workers AI allowance is used up for today.');
  }
  let res;
  try {
    res = await fetch(`${import.meta.env.BASE_URL}api/agent`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, turnId, trip: ctx.trip, confirmed: ctx.confirmed, seats: ctx.seats, withdrawn: ctx.withdrawn, event }) });
  } catch {
    return fail('unavailable', 'Could not reach the live agent.');
  }
  const type = res.headers.get('Content-Type') || '';
  if (!res.ok || !type.includes('ndjson')) {
    let body = {};
    try { body = await res.json(); } catch { /* not json */ }
    return fail(body.errorKind ?? body.outcome?.errorKind ?? (res.status === 429 ? 'rate_limited' : 'unavailable'), body.message ?? body.outcome?.error ?? `Live agent unavailable (${res.status}).`);
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '', gotOutcome = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.type === 'start') store.live.model = msg.model;
        if (msg.type === 'trail' && !record((h, now) => A.recordTrail(h, msg.turnId, 'live', msg.entry, now))) { reader.cancel(); return; }
        if (msg.type === 'outcome') {
          gotOutcome = true;
          if (msg.outcome.status === 'model_error') store.lastLiveFailure = { errorKind: msg.outcome.errorKind, error: msg.outcome.error, text, event };
          record((h, now) => A.recordOutcome(h, msg.turnId, 'live', msg.outcome, now));
        }
      }
    }
  } catch {
    if (!gotOutcome) return fail('timeout', 'The live response was interrupted.');
  }
  if (!gotOutcome) fail('timeout', 'The live agent did not finish.');
}

function continueInGuided() {
  const f = store.lastLiveFailure;
  setMode('guided');
  ask({ text: f?.text ?? '', event: f?.event ?? null, reason: 'Continuing in the guided demo with the same request.' });
}

function setMode(mode) {
  if (mode === 'live' && !store.live.available) { toast(store.live.reason); return; }
  store.mode = mode;
  persist();
  render();
}

function lastRequestText() {
  const s = current().state;
  const req = [...s.trail].reverse().find((t) => t.kind === 'request' && t.by === 'you');
  return req ? req.summary.replace(/^“|”$/g, '') : '';
}

function submitAsk() {
  const text = $('#request').value.trim();
  if (text.length > LIMITS.maxRequestChars) { toast(`Keep it under ${LIMITS.maxRequestChars} characters.`); return; }
  $('#request').value = '';
  updateCount();
  if (!text) ask({ event: { type: 'replan' }, reason: 'Plan with my current limits.' });
  else ask({ text });
}

// ---- user actions: every one goes through Standby's own actions --------------------------
/** Choosing a route card shows it on paper. While a quote waits, the quote is declined first. */
function onCard(id) {
  const { state: s, atLatest } = current();
  if (!atLatest || s.phase === 'issued') return;
  const active = activeOptionId(s);
  if (active === id) { if (ticket && ticket.status().frame === 0) ticket.reprint(); return; }
  mutate((h, now) => {
    let next = h;
    if (A.headState(next).phase === 'awaitingApproval') next = A.decline(next, now).h;
    return A.focus(next, id, now);
  });
}

/** Review: code rechecks seats and makes a quote. The confirmation opens only for a real quote. */
async function onReview() {
  const { state: s } = current();
  if (s.phase === 'awaitingApproval' && s.quote) { openReview(); return; }
  const id = activeOptionId(s);
  if (!id || s.phase !== 'offered') return;
  const res = mutate((h, now) => A.select(h, id, now), { allowAtCheckpoint: false });
  if (!res) return;
  if (res.seatsLost) {
    toast('Seats changed on the recheck. Your backup is still held. Standby is replanning.');
    await sleep(motionQuery.matches ? 0 : 900);
    ask({ event: { type: 'seatsLost', optionId: id }, reason: 'Seats changed on recheck. Asking Standby to replan.' });
  } else if (res.blocked) toast(`Can’t approve this route: ${res.blocked}.`);
  else if (current().state.phase === 'awaitingApproval') openReview();
}

function onDismiss() {
  mutate((h, now) => A.append(A.focus(h, null, now), { type: 'note', by: 'you', text: 'Declined this route. Backup still held.', t: now }), { allowAtCheckpoint: false });
}

function onDecline() {
  mutate((h, now) => A.decline(h, now), { allowAtCheckpoint: false });
}

/** Approval is the existing atomic check: exact quote, exception, limits, expiry and seats. */
function onApprove(exceptionAccepted) {
  if (store.approving) return null;
  store.approving = true;
  const { state } = current();
  const res = mutate((h, now) => A.approve(h, { exceptionAccepted, quoteId: state.quote?.quoteId }, now), { allowAtCheckpoint: false });
  setTimeout(() => { store.approving = false; }, 400);
  return res;
}

function onConstraints(next) {
  mutate((h, now) => A.setConstraints(h, next, 'you', now));
}

// ---- view helpers ----------------------------------------------------------------------------
function legHtml(it) {
  const intro = `<p class="intro">${people(it.party)} · ${it.split ? 'Separate routes' : duration(it.groups[0].minutes)} · Local times</p>`;
  return intro + it.groups.map((g) => {
    const head = it.split ? `<p class="transfer"><b>${esc(g.label)}</b> · ${duration(g.minutes)}</p>` : '';
    return head + g.legs.map((l, i) => {
      const seats = l.seats.filter(Boolean);
      const seatText = seats.length === l.seats.length && seats.length
        ? `${seats.length === 1 ? 'Seat' : 'Seats'} ${seats.join(', ')}`
        : '<span class="seat-note">Seats assigned when you approve</span>';
      return `${i ? `<div class="transfer">${duration(g.layovers[i - 1].minutes)} in ${esc(city(l.origin))}</div>` : ''}
      <div class="leg"><div><strong>${esc(city(l.origin))} → ${esc(city(l.dest))}</strong><b>${esc(l.number)}</b></div>
      <div><span>${l.dep.date} · ${l.dep.time} ${l.origin}</span><span>${l.arr.date} · ${l.arr.time} ${l.dest}</span></div>
      <small>${duration(l.minutes)} · ${seatText}</small></div>`;
    }).join('');
  }).join('');
}
function totalHtml(it) {
  const left = it.split ? `${people(it.party)} on separate routes` : `${money(it.perPersonEUR)} × ${people(it.party)}`;
  return `<div class="total"><span>${left}</span><b>${money(it.totalEUR)} extra</b></div>`;
}

/** One dialog shell: fixed header, a body that alone scrolls, and an optional footer that keeps the
 *  primary action in view on short screens. */
function modal(title, html, kind, foot = '') {
  $('#modalTitle').textContent = title;
  const body = $('#inside');
  body.innerHTML = html;
  body.scrollTop = 0;
  const f = $('#dlg-foot');
  f.innerHTML = foot;
  f.hidden = !foot;
  ui.modal = kind ?? null;
  const pop = $('#pop');
  pop.dataset.kind = kind ?? '';
  if (!pop.open) pop.showModal();
}
function closeModal() { const pop = $('#pop'); if (pop.open) pop.close(); }

function openDetails() {
  const { state: s } = current();
  const v = viewOf(s);
  if (v.kind === 'backup') return openBackup();
  const title = v.kind === 'confirmed' ? 'Confirmed itinerary' : v.kind === 'quote' ? 'Quoted itinerary' : 'Flight details';
  const note = v.kind === 'confirmed' ? 'Simulated journey · No payment or real booking. The barcode is decorative.' : 'Simulated journey · Nothing is booked until you approve.';
  modal(title, legHtml(v.it) + totalHtml(v.it) + `<p>${note}</p>`, 'details');
}

function openBackup() {
  const { state: s } = current();
  if (s.phase === 'issued') return openDetails();
  const w = worldOf(s);
  const it = itinerary(w, w.fallbackId, { seatMap: s.booking.seats });
  const meets = evaluate(w, w.fallbackId, s.seats, s.constraints).meets;
  const cx = cancelledOf(w);
  modal('Backup held', `<p>${esc(cx.number)} from ${esc(city(cx.from))} to ${esc(city(cx.to))} was cancelled. This replacement stays reserved until you approve another route.</p>${legHtml(it)}<p>No extra cost · ${meets ? 'Meets your deadline' : 'Arrives after your deadline'}</p>`, 'backup');
}

function openReview(error = '') {
  const { state: s, atLatest } = current();
  if (s.phase !== 'awaitingApproval' || !s.quote || !atLatest) return;
  const q = s.quote;
  const v = viewOf(s);
  if (v.kind !== 'quote') return;
  const keep = $('#allow')?.checked;
  modal('Confirm this change?', `${legHtml(v.it)}${totalHtml(v.it)}
    <p>This replaces your backup for ${people(s.trip.party)}. Standby rechecks the quote, your limits and the seats before switching everyone at once. This is a simulation. No payment will be taken.</p>
    <p class="quote"><span>Quote ${esc(q.quoteId)}</span><span id="validity"></span></p>`, 'review',
    `${q.overageEUR > 0 ? `<label class="check"><input type="checkbox" id="allow"><span>Allow ${money(q.overageEUR)} above the ${money(q.limitEUR)} budget</span></label>` : ''}
    <p class="err" id="review-error" role="alert" ${error ? '' : 'hidden'}>${esc(error)}</p>
    <button class="primary" id="ok" ${q.overageEUR > 0 ? 'disabled' : ''}>Approve ${money(q.totalExtraEUR)}</button>`);
  if (keep && $('#allow')) { $('#allow').checked = true; $('#ok').disabled = false; }
  tickValidity();
}
function tickValidity() {
  const el = $('#validity');
  const { state: s } = current();
  if (!el || !s.quote) return;
  const left = Math.max(0, s.quote.expiresAt - Date.now());
  el.textContent = left ? `Valid ${Math.floor(left / 60000)}:${String(Math.floor((left % 60000) / 1000)).padStart(2, '0')}` : 'Expired';
}

function approveFromReview() {
  const { state: s } = current();
  const q = s.quote;
  if (!q || ui.modal !== 'review') return;
  const exception = Boolean($('#allow')?.checked);
  if (q.overageEUR > 0 && !exception) return;
  const res = onApprove(exception);
  if (!res) return;
  if (res.ok) { closeModal(); scrollTicketIntoView(); return; }
  const after = current().state;
  if (after.phase === 'awaitingApproval') openReview(res.reason ?? 'Not approved. Your backup is unchanged.');
  else { closeModal(); toast(`${res.reason ?? 'The switch was refused.'} Your backup is still held.`); }
}

// ---- trip editor -----------------------------------------------------------------------------
// The journey and its limits are edited together. A draft lives only in the dialog: Cancel leaves the
// current trip untouched. Submitting a different journey (or any journey after a pass was issued)
// starts a separate simulation; the old one, including an issued pass, stays in history.
const airportLabel = (code) => { const a = AIRPORTS[code]; return `${a.city} · ${a.name.replace(a.city, '').trim() || a.name} (${code})`; };

function draftFromState(s) {
  return { trip: { ...s.trip }, c: { ...s.constraints }, touched: { deadline: false, budget: false } };
}

/** Re-derive the parts of the draft that depend on the journey: defaults, deadline range and hubs. */
function settleDraft(d, prevTrip) {
  const { trip, error } = normaliseTrip(d.trip);
  if (error) return error;
  const w = worldFor(trip);
  if (!d.touched.deadline) { d.c.arriveBy = w.defaults.arriveBy; d.c.arriveByDate = w.defaults.arriveByDate; }
  else if (prevTrip && prevTrip.date !== trip.date) {
    const shift = Math.round((Date.parse(trip.date) - Date.parse(prevTrip.date)) / 864e5);
    d.c.arriveByDate = addDays(d.c.arriveByDate, shift);
  }
  const lo = trip.date, hi = addDays(trip.date, 2);
  if (d.c.arriveByDate < lo) d.c.arriveByDate = lo;
  if (d.c.arriveByDate > hi) d.c.arriveByDate = hi;
  if (!d.touched.budget) d.c.maxExtraTotalEUR = w.defaults.maxExtraTotalEUR;
  d.c.avoid = d.c.avoid.filter((a) => w.hubs.includes(a));
  d.w = w;
  return null;
}

function tripFormHtml(d, s) {
  const w = d.w;
  const t = d.trip;
  const issued = s.phase === 'issued';
  const journeyChanged = !sameTrip(t, s.trip);
  const fresh = issued || journeyChanged;
  const airports = (codes) => codes.map((c) => ({ value: c, label: airportLabel(c) }));
  const dest = AIRPORTS[t.to];
  return `
    <fieldset class="journey"><legend>Journey</legend>
      <div class="ends">
        ${listboxField({ name: 'from', label: 'From', value: t.from, options: airports(ENDPOINTS) })}
        <button type="button" class="swap" id="swap" aria-label="Swap From and To" title="Swap From and To">${ico('swap')}</button>
        ${listboxField({ name: 'to', label: 'To', value: t.to, options: airports(destinationsFor(t.from)) })}
      </div>
    </fieldset>
    <div class="formgrid">
      ${dateField({ name: 'date', label: 'Departure date', value: t.date, min: '2026-01-01', max: '2035-12-31' })}
      ${listboxField({ name: 'party', label: 'Travellers', value: String(t.party), options: Array.from({ length: MAX_PARTY }, (_, i) => ({ value: String(i + 1), label: people(i + 1) })) })}
      <fieldset class="wide deadline"><legend>Arrive in ${esc(dest.city)} by <span class="fine">local time, 24-hour</span></legend>
        <div class="pair">
          ${dateField({ name: 'arriveByDate', label: 'Arrival date', value: d.c.arriveByDate, min: t.date, max: addDays(t.date, 2), labelHidden: true })}
          ${timeField({ name: 'arriveBy', label: 'Arrival time', value: d.c.arriveBy, labelHidden: true })}
        </div>
      </fieldset>
      <label class="wide">Group budget for ${partyWord(t.party)} (€)<input name="budget" type="number" inputmode="numeric" required min="0" max="5000" step="1" value="${d.c.maxExtraTotalEUR}"></label>
      ${t.party > 1 ? `<label class="check wide"><input type="checkbox" name="together" ${d.c.together ? 'checked' : ''}><span>Keep everyone on the same flights</span></label>` : ''}
      <fieldset class="wide"><legend>Avoid connecting in</legend><div class="avoid">${w.hubs.map((k) => `<label class="check"><input type="checkbox" name="avoid" value="${k}" ${d.c.avoid.includes(k) ? 'checked' : ''}><span>${esc(city(k))} <span class="code">${k}</span></span></label>`).join('')}</div></fieldset>
    </div>
    <p class="fine" id="trip-note">${fresh
      ? `Starts a separate simulation for ${esc(city(t.from))} → ${esc(city(t.to))}, ${formatDateKey(t.date)}, ${people(t.party)}. Fares, seats and times are recalculated. ${issued ? 'The issued pass stays in history.' : 'Your current trip stays in history.'}`
      : 'Changing a limit voids any open offer. Nothing is booked until you approve.'} Fictional schedules; times are local.</p>`;
}
const tripSubmitLabel = (d, s) => (s.phase === 'issued' || !sameTrip(d.trip, s.trip) ? 'Start new simulation' : 'Update trip');

function openTripEditor({ focus = 'from' } = {}) {
  const { state: s } = current();
  // The draft opens with the current limits. Fields the person has not touched in this dialog follow
  // the new journey's defaults when the journey changes.
  const d = { ...draftFromState(s), w: worldOf(s) };
  const issued = s.phase === 'issued';
  modal(issued ? 'New trip' : 'Edit trip', '<form id="tripForm" novalidate></form>', 'trip',
    `<p class="err" id="trip-error" role="alert" hidden></p>
     <div class="row end"><button type="button" id="trip-cancel">Cancel</button><button type="submit" form="tripForm" class="primary" id="trip-submit"></button></div>`);
  const form = $('#tripForm');
  const paint = (focusName) => {
    const keep = $('#inside').scrollTop;
    form.innerHTML = tripFormHtml(d, s);
    enhancePickers(form, $('#pop'), { onInvalid: (msg) => showError(msg) });
    $('#inside').scrollTop = keep;
    $('#trip-submit').textContent = tripSubmitLabel(d, s);
    const el = focusName === 'swap' ? $('#swap') : form.querySelector(`[data-name="${focusName}"] .pick-field`);
    el?.focus?.({ preventScroll: true });
  };
  const journey = (name, mutateTrip) => {
    const prev = { ...d.trip };
    mutateTrip(d.trip);
    if (!destinationsFor(d.trip.from).includes(d.trip.to)) d.trip.to = destinationsFor(d.trip.from)[0];
    const e = settleDraft(d, prev);
    if (e) { d.trip = prev; showError(e); return; }
    paint(name);
  };
  const showError = (msg) => { const el = $('#trip-error'); el.textContent = msg; el.hidden = !msg; };
  form.addEventListener('change', (e) => {
    const t = e.target, f = form.elements;
    if (t.name === 'from') journey('from', (x) => { x.from = t.value; });
    else if (t.name === 'to') journey('to', (x) => { x.to = t.value; });
    else if (t.name === 'party') journey('party', (x) => { x.party = Number(t.value); });
    else if (t.name === 'date') { if (normaliseTrip({ ...d.trip, date: t.value }).error) showError('Choose a departure date between 2026 and 2035.'); else journey('date', (x) => { x.date = t.value; }); }
    else if (t.name === 'arriveBy' || t.name === 'arriveByDate') {
      // Typed time is read only once it is a valid HH:mm; the picker validates as you leave the field.
      if (t.name === 'arriveBy' && !TIME_RE.test(t.value)) return;
      showError('');
      d.touched.deadline = true; d.c.arriveBy = f.arriveBy.value || d.c.arriveBy; d.c.arriveByDate = f.arriveByDate.value || d.c.arriveByDate;
    }
    else if (t.name === 'together') d.c.together = t.checked;
    else if (t.name === 'avoid') d.c.avoid = [...form.querySelectorAll('[name="avoid"]:checked')].map((x) => x.value);
  });
  form.addEventListener('input', (e) => {
    if (e.target.name !== 'budget') return;
    d.touched.budget = true;
    const v = Number(e.target.value);
    if (e.target.value !== '' && Number.isFinite(v)) d.c.maxExtraTotalEUR = v;
  });
  form.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.id === 'swap') journey('swap', (x) => { [x.from, x.to] = [x.to, x.from]; });
  });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const f = form.elements;
    const budget = Number(f.budget.value);
    if (f.budget.value === '' || !Number.isFinite(budget) || budget < 0 || budget > 5000) { showError('Enter a group budget from €0 to €5,000.'); f.budget.focus(); return; }
    if (!f.arriveByDate.value) { showError('Enter the latest arrival date.'); return; }
    if (!TIME_RE.test(f.arriveBy.value)) { showError('Enter a 24-hour time such as 09:30.'); f.arriveBy.focus(); return; }
    const { trip, error } = normaliseTrip(d.trip);
    if (error) { showError(error); return; }
    const w = worldFor(trip);
    const wanted = { ...d.c, arriveBy: f.arriveBy.value, arriveByDate: f.arriveByDate.value, maxExtraTotalEUR: budget, together: trip.party > 1 ? Boolean(f.together?.checked) : true };
    const c = normaliseConstraints(w, wanted);
    if (c.arriveByDate !== wanted.arriveByDate) { showError(`Choose an arrival date from ${formatDateKey(trip.date)} to ${formatDateKey(addDays(trip.date, 2))}.`); return; }
    const now = current().state;
    const fresh = now.phase === 'issued' || !sameTrip(trip, now.trip);
    if (!fresh) {
      closeModal();
      if (constraintsKey(c) !== constraintsKey(now.constraints)) onConstraints(c);
      return;
    }
    store.lastLiveFailure = null;
    ui.passenger = 0;
    const res = mutate((h, t) => A.setTrip(h, trip, c, t, { fresh: true }));
    if (res?.error) { showError(res.error); return; }
    closeModal();
    toast(`New simulation: ${city(trip.from)} → ${city(trip.to)}, ${people(trip.party)}.`);
  });
  paint(focus);
}

function openInfo() {
  modal('About this preview', `<p>Standby is a private rebooking simulation with fictional schedules, prices and seats. There are no real bookings, payments or flights.</p>
    <p>In the guided demo a rule-based planner runs in your browser. Live AI sends your request to Cloudflare Workers AI on the free tier. Either way, code checks every route, price, seat and limit, and only you approve a change.</p>
    <p>Times are local to each airport. Your budget covers everyone. The printed pass summarises the trip; open Flight details for every leg and seat. Select the cancellation notice to see the old route.</p>
    <p>Night map · NASA Earth Observatory, Black Marble 2016. Geist and Geist Mono · SIL Open Font License. Rive runtime · MIT License.</p>`, 'info');
}

// ---- rendering ---------------------------------------------------------------------------------
let ticket, player, globe;

function render() {
  const nav = current();
  const s = nav.state;
  renderHeader(s);
  renderMap(s, nav);
  renderTicket(s);
  renderAside(s);
  renderDrawer(s, nav);
  ui.firstRender = false;
}

function renderHeader(s) {
  const issued = s.phase === 'issued';
  $('#edit').querySelector('span').textContent = issued ? 'New trip' : 'Edit trip';
  $('#trip-card-edit').textContent = issued ? 'New trip' : 'Edit trip';
  $('#backup').querySelector('span').textContent = issued ? 'Confirmed' : 'Backup held';
  $('#backup').title = issued ? 'Confirmed itinerary' : 'Reservation details';
  $('#mode-label').textContent = store.mode === 'live' ? 'Live AI · simulated' : 'Simulation';
  $('#ask-open').classList.toggle('is-busy', Boolean(s.turn?.running));
  document.body.dataset.phase = s.phase;
}

function renderMap(s, nav) {
  const w = worldOf(s);
  $('#fromTitle').textContent = city(w.origin);
  $('#toTitle').textContent = city(w.destination);
  const re = $('#route-edit');
  re.setAttribute('aria-label', s.phase === 'issued' ? 'New trip' : 'Edit trip');
  re.title = s.phase === 'issued' ? 'New trip' : 'Edit trip';
  $('#original-text').textContent = `${city(cancelledOf(w).from)} connection cancelled`;
  $('#party').innerHTML = `${people(w.pax)}<span class="pdate"> · ${formatDateKey(s.trip.date)}</span>`;
  $('#deadline').textContent = deadlineText(s.constraints);
  $('#limit').innerHTML = `<b>${money(s.constraints.maxExtraTotalEUR)}</b> budget<span class="count"> ${forGroup(w.pax)}</span>`;

  const cards = routeCards(s);
  const active = activeOptionId(s);
  const locked = s.phase === 'issued' || !nav.atLatest;
  const rows = $('.rows');
  const html = cards.map((c, i) => `<button class="choice" data-route="${c.optionId}" aria-pressed="${c.optionId === active}" ${!c.selectable || (locked && c.optionId !== active) ? 'disabled' : ''} aria-label="${esc(`${c.title}, ${c.cost} extra, ${c.arrives.toLowerCase()}, ${c.note}${c.pick ? ', Standby’s pick' : ''}`)}">
<span class="optionTitle"><span class="ring">${ico('check')}</span>${esc(c.title)}</span><strong>${c.cost}</strong><small>${c.arrives}</small><small class="${c.saving ? 'saving' : !c.selectable ? 'blocked' : ''}">${esc(c.note)}</small></button>`).join('');
  if (rows.dataset.html !== html) {
    const focused = document.activeElement?.dataset?.route;
    rows.innerHTML = html; rows.dataset.html = html;
    if (focused) rows.querySelector(`[data-route="${focused}"]`)?.focus({ preventScroll: true });
  }
  rows.querySelectorAll('.choice').forEach((b, i) => {
    const hint = () => globe?.hint(b.getAttribute('aria-pressed') === 'true' || b.disabled ? null : cards[i].paths);
    b.onpointerenter = (e) => { if (e.pointerType === 'mouse') hint(); };
    b.onfocus = hint;
    b.onblur = b.onpointerleave = () => globe?.hint(null);
  });

  const v = viewOf(s);
  const spec = { from: w.origin, to: w.destination, paths: v.it.paths, cancelled: originalPath(w), label: `${city(w.origin)} to ${city(w.destination)}, ${v.it.label}${v.kind === 'backup' ? ', your held backup' : ''}` };
  const animate = !ui.firstRender && nav.atLatest && ui.lastActive !== active;
  ui.lastActive = active;
  globe?.set(spec, animate);
}

function trailLast(s, kinds) { return [...s.trail].reverse().find((t) => kinds.includes(t.kind)); }

/** The decision panel: one state, derived from Standby's state and the ticket's playback. */
function asideState(s, tk) {
  const nav = current();
  const over = (q) => q && q.overageEUR > 0;
  const budget = money(s.constraints.maxExtraTotalEUR);
  if (!nav.atLatest) {
    return { title: store.replaying ? 'Replaying history' : 'Earlier step', icon: 'info', msg: `Step ${nav.idx + 1} of ${nav.total} · recorded, nothing runs again`, primary: { label: store.replaying ? 'Stop replay' : 'Back to latest', act: 'latest' }, secondary: { label: 'History', act: 'open-agent' } };
  }
  if (s.turn?.running) {
    const last = s.trail.at(-1);
    return { title: 'Planning', spin: true, msg: last?.summary ?? 'Standby is working…', primary: { label: store.mode === 'live' ? 'Live AI is working…' : 'Planning…', disabled: true }, secondary: { label: 'Activity', act: 'open-agent' } };
  }
  if (s.pending) {
    const relax = s.pending.relaxations.map(describeChange).join(' and ');
    return { title: 'Check this change', icon: 'warn', warn: true, msg: `Standby read your request as ${relax}. That relaxes a limit.`, primary: { label: 'Confirm and replan', act: 'confirm' }, secondary: { label: 'Keep my limits', act: 'keep' } };
  }
  if (s.clarification) return { title: 'A quick question', icon: 'info', msg: s.clarification.question, primary: { label: 'Answer', act: 'open-agent' }, secondary: null };
  if (s.agentError) {
    const live = s.agentError.mode === 'live';
    return { title: 'Planning stopped', icon: 'warn', warn: true, msg: `${s.agentError.message ?? 'The agent stopped.'} Your backup is kept.`, primary: live ? { label: 'Continue in guided demo', act: 'guided' } : { label: 'Try again', act: 'replan' }, secondary: live ? { label: 'Retry live', act: 'retry' } : null };
  }
  if (s.phase === 'issued') {
    if (tk.playing) return { title: 'Confirmed trip', icon: 'info', msg: 'Printing your confirmed trip…', primary: { label: 'Pause', act: 'tk-pause' }, secondary: null };
    if (tk.frame < LAST_FRAME) return { title: 'Playback paused', icon: 'info', msg: 'Booking confirmed · Playback paused', primary: { label: 'Resume', act: 'tk-resume' }, secondary: { label: 'Reprint', act: 'tk-reprint' }, track: true };
    const lb = bookingLabels(s);
    return { title: 'Pass issued', icon: 'check', msg: lb ? `${lb.seats} · ${lb.budget}` : `Confirmed for ${people(s.trip.party)} · Simulation`, primary: { label: 'Replay takeoff', act: 'tk-replay' }, secondary: { label: 'Reprint', act: 'tk-reprint' }, track: true };
  }
  if (s.phase === 'awaitingApproval' && s.quote && s.quote.expiresAt > Date.now()) {
    const q = s.quote;
    const left = Math.max(0, q.expiresAt - Date.now());
    const valid = `quote valid ${Math.floor(left / 60000)}:${String(Math.floor((left % 60000) / 1000)).padStart(2, '0')}`;
    if (tk.playing) return { title: 'Printing', icon: 'info', msg: 'Printing for review…', primary: { label: 'Pause', act: 'tk-pause' }, secondary: { label: 'Decline', act: 'decline' } };
    if (tk.paused) return { title: 'Playback paused', icon: 'info', msg: 'Playback paused', primary: { label: 'Resume', act: 'tk-resume' }, secondary: { label: 'Decline', act: 'decline' }, track: true };
    return { title: 'Awaiting approval', icon: over(q) ? 'warn' : 'check', warn: over(q), msg: `${over(q) ? `${money(q.overageEUR)} over your ${budget} budget` : `Within your ${budget} budget`} · ${valid}`, primary: { label: 'Review change', act: 'review', arrow: true }, secondary: { label: 'Decline', act: 'decline' } };
  }
  if (s.phase === 'offered' && activeOptionId(s)) {
    const e = evaluate(worldOf(s), activeOptionId(s), s.seats, s.constraints, s.withdrawn);
    if (tk.playing) return { title: tk.target === 0 ? 'Proposed change' : 'Printing', icon: 'info', msg: tk.target === 0 ? 'Returning the pass…' : 'Printing a look at this route…', primary: { label: 'Pause', act: 'tk-pause' }, secondary: { label: 'Decline', act: 'dismiss' } };
    if (tk.paused) return { title: 'Playback paused', icon: 'info', msg: 'Playback paused', primary: { label: 'Resume', act: 'tk-resume' }, secondary: { label: 'Decline', act: 'dismiss' }, track: true };
    const blocking = e.violations.filter((x) => !x.includes('over your'));
    if (blocking.length) return { title: 'Proposed change', icon: 'warn', warn: true, msg: `Can’t approve: ${blocking[0]}.`, primary: { label: 'Find another route', act: 'replan' }, secondary: { label: 'Decline', act: 'dismiss' } };
    const pick = s.proposal?.optionId === e.optionId;
    return { title: pick ? `Standby’s pick${s.proposal.mode === 'live' ? ' · Live AI' : ''}` : 'Alternative route', icon: e.overageEUR ? 'warn' : 'check', warn: e.overageEUR > 0, msg: e.overageEUR ? `${money(e.overageEUR)} over your ${budget} budget` : `Within your ${budget} budget`, primary: { label: 'Review change', act: 'review', arrow: true }, secondary: { label: 'Decline', act: 'dismiss' } };
  }
  if (s.phase === 'withdrawn' || (s.phase === 'awaitingApproval' && s.quote)) {
    const last = trailLast(s, ['rejected', 'approval', 'note']);
    const expired = s.phase === 'awaitingApproval';
    return { title: 'Offer withdrawn', icon: 'warn', warn: true, msg: expired ? 'This quote expired. Your backup is still held.' : last?.summary ?? 'The offer was withdrawn. Your backup is still held.', primary: { label: 'Find another route', act: 'replan' }, secondary: { label: 'Type a request', act: 'open-agent' } };
  }
  const changed = s.trail.at(-1)?.kind === 'constraints';
  const fresh = s.trail.at(-1)?.kind === 'note' && s.trail.at(-2)?.kind === 'trip';
  return { title: 'Your trip', icon: 'shield', msg: changed ? 'Limits updated. Ask Standby to replan.' : fresh ? 'New simulation. Your backup is held. Ask Standby for a faster route.' : 'Your backup is held. Ask Standby for a faster route.', primary: { label: changed ? 'Replan' : 'Find a faster route', act: 'replan' }, secondary: { label: 'Type a request', act: 'open-agent' } };
}

function renderAside(s) {
  const v = viewOf(s);
  const it = v.it;
  const lb = v.kind === 'confirmed' ? bookingLabels(s) : null;
  $('#direction').textContent = v.kind === 'backup' ? 'Backup held' : lb ? lb.title : it.label;
  $('#subtitle').textContent = `${v.kind === 'backup' ? `Via ${city(fallbackHub(v.w))} · ` : ''}Arrives ${it.arrive.time} · ${it.arrive.date}`;
  $('#cost').textContent = money(it.totalEUR);
  $('#costDetail').textContent = v.kind === 'backup' ? 'No extra cost' : `Extra ${forGroup(v.w.pax)}`;
  $('#details').innerHTML = `${v.kind === 'backup' ? 'Backup details' : 'Flight details'} ${ico('right')}`;
  const tk = ticket?.status() ?? { frame: 0, playing: false, paused: false, target: 0, hasPaper: false };
  const a = asideState(s, tk);
  $('#passTitle').textContent = a.title;
  const status = $('#status');
  const statusHtml = `${a.spin ? '<span class="spin" aria-hidden="true"></span>' : ico(a.icon)}<span>${esc(a.msg)}</span>`;
  if (status.dataset.html !== statusHtml) { status.innerHTML = statusHtml; status.dataset.html = statusHtml; }
  status.dataset.ok = String(!a.warn);
  const go = $('#go'), back = $('#back');
  go.innerHTML = esc(a.primary.label) + (a.primary.arrow ? ico('right') : '');
  go.dataset.act = a.primary.act ?? '';
  go.disabled = Boolean(a.primary.disabled) || (!ticket && a.primary.act?.startsWith('tk-'));
  back.hidden = !a.secondary;
  if (a.secondary) { back.textContent = a.secondary.label; back.dataset.act = a.secondary.act; }
  const done = s.phase === 'issued' && !tk.playing && tk.frame === LAST_FRAME;
  $('#print').hidden = done;
  $('#print').disabled = !ticket || tk.playing || !tk.hasPaper;
  document.body.dataset.show = String(Boolean(a.track) && tk.hasPaper);
  const track = $('#track');
  track.disabled = !tk.hasPaper;
  track.max = String(s.phase === 'issued' ? LAST_FRAME : 112);
  track.setAttribute('aria-valuetext', `Frame ${Math.round(tk.frame)} of ${LAST_FRAME}${tk.confirmed ? '' : ', proof before approval'}`);
}

function renderTicket(s) {
  const nav = current();
  const branch = store.history.current;
  // Only changes made at the latest step animate, with sound. History, replay and branch
  // switches jump silently to the pose that step recorded.
  const animate = !ui.firstRender && nav.atLatest && ui.lastNav?.atLatest === true && ui.lastNav.branch === branch;
  ui.lastNav = { atLatest: nav.atLatest, branch };
  const snap = ticketSnapshot(s, { passenger: ui.passenger });
  if (ticket) ticket.show(snap, { animate });
  const v = viewOf(s);
  const state = !snap ? `No pass printed. Your backup via ${city(fallbackHub(v.w))} is held.`
    : snap.confirmed ? 'Simulated boarding pass, issued and stamped. Decorative barcode, not for travel.'
    : s.phase === 'awaitingApproval' ? 'Simulated boarding pass printed for review, waiting for your approval. Nothing is booked.'
    : 'Simulated boarding pass printed for a look. Nothing is booked.';
  $('#ticket-desc').textContent = snap ? `${state} ${snap.itinerary}` : state;
  const shown = snap?.split ? v.it.groups[snap.passenger]?.size ?? 1 : s.trip.party;
  $('#render').setAttribute('aria-label', snap ? `Simulated trip summary. ${city(s.trip.from)} to ${city(s.trip.to)}, ${v.it.label}, ${people(shown)}, ${snap.fields.departureTime} to ${snap.fields.arrivalTime}. ${snap.fields.total}.` : 'Standby boarding pass printer, empty.');
  const pax = $('#pax');
  pax.hidden = !snap?.split;
  const paxHtml = snap?.split ? v.it.groups.map((g, i) => `<button data-pax="${i}" aria-pressed="${i === snap.passenger}">${esc(g.label)}</button>`).join('') : '';
  if (pax.dataset.html !== paxHtml) { pax.innerHTML = paxHtml; pax.dataset.html = paxHtml; }
}

function renderDrawer(s, nav) {
  for (const b of document.querySelectorAll('[data-mode]')) {
    const on = b.dataset.mode === store.mode;
    b.setAttribute('aria-checked', String(on));
    b.tabIndex = on ? 0 : -1;
    if (b.dataset.mode === 'live') b.setAttribute('aria-disabled', String(!store.live.available));
  }
  const live = store.mode === 'live';
  $('#mode-status').innerHTML = live
    ? `Live AI: <b>${esc(store.live.model || '@cf/ibm-granite/granite-4.0-h-micro')}</b> plans; code checks every route, fare and seat. If it stops, your progress is kept.`
    : `Guided demo: a rule-based planner in your browser. No AI is used.${store.live.checked && !store.live.available ? ` <span class="offline">${esc(store.live.reason)}</span>` : ''}`;
  $('#privacy').hidden = !live;
  const w = worldOf(s);
  const lb = bookingLabels(s);
  $('#trip-card').innerHTML = `<b>${esc(city(w.origin))} ${w.origin} → ${esc(city(w.destination))} ${w.destination}</b><br>${formatDateKey(s.trip.date)} · ${people(w.pax)} · arrive by ${esc(deadlineText(s.constraints))} · ${money(s.constraints.maxExtraTotalEUR)} budget${s.constraints.avoid.length ? ` · avoiding ${esc(s.constraints.avoid.map(city).join(', '))}` : ''}${lb ? `<br><span class="ok">${esc(lb.title)} · ${esc(lb.seats)} · ${esc(lb.budget)}</span>` : ''}`;
  const rec = s.phase === 'issued' ? { text: 'This trip is issued. Start a new trip to plan another journey.', optionId: null } : recommendation(s);
  $('#rec-text').textContent = rec.text;
  const recBtn = $('#rec-show');
  recBtn.hidden = !rec.optionId || rec.optionId === activeOptionId(s) || !nav.atLatest || !['idle', 'offered', 'withdrawn'].includes(s.phase);
  recBtn.dataset.route = rec.optionId ?? '';
  const ex = exampleFor(w, s.constraints);
  $('#request').placeholder = `For example: ${ex.charAt(0).toLowerCase()}${ex.slice(1)}`;
  $('#ask-btn').disabled = Boolean(s.turn?.running && nav.atLatest) || store.replaying || s.phase === 'issued';
  $('#request').disabled = s.phase === 'issued';

  let html = '';
  if (s.pending && nav.atLatest) {
    const p = s.pending;
    html = `<div class="callout is-warn" role="group" aria-labelledby="confirm-h"><p id="confirm-h"><b>Here’s how I read your request.</b> Relaxing a hard limit needs your OK. Nothing was searched with it yet.</p>
      <ul>${p.changes.map((c) => `<li class="${p.relaxations.some((r) => r.field === c.field) ? 'relax' : ''}">${esc(describeChange(c))}</li>`).join('')}</ul>
      <div class="row"><button class="primary" data-act="confirm">Confirm and replan</button><button data-act="keep">Keep my limits</button></div></div>`;
  } else if (s.clarification && nav.atLatest) {
    html = `<div class="callout"><p><b>${esc(s.clarification.question)}</b></p><div class="row">${s.clarification.choices.map((c) => `<button class="chip" data-answer="${esc(c)}">${esc(c)}</button>`).join('')}</div></div>`;
  } else if (s.agentError && nav.atLatest) {
    const live = s.agentError.mode === 'live';
    html = `<div class="callout is-warn" role="alert"><p><b>${live ? 'Live AI stopped.' : 'The planner stopped.'}</b> ${esc(s.agentError.message ?? '')} Your progress and backup are kept.</p>
      ${live ? '<div class="row"><button class="primary" data-act="guided">Continue in guided demo</button><button data-act="retry">Try live again</button></div>' : ''}</div>`;
  }
  const box = $('#agent-callout');
  if (box.dataset.html !== html) { box.innerHTML = html; box.dataset.html = html; }

  const label = { model: 'Live AI', rules: 'Guided', code: 'Code', you: 'You', test: 'Test' };
  $('#trail-count').textContent = `${s.trail.length} step${s.trail.length === 1 ? '' : 's'}`;
  const trail = s.trail.map((t) => `<li data-by="${esc(t.by)}"><span class="by">${esc(label[t.by] ?? t.by)}</span><span class="${t.kind === 'error' || t.kind === 'rejected' ? 'err' : ''}">${t.tool ? `<code>${esc(t.tool)}</code> ` : ''}${esc(t.summary)}</span></li>`).join('');
  const list = $('#trail-list');
  if (list.dataset.html !== trail) { list.innerHTML = trail; list.dataset.html = trail; list.scrollTop = list.scrollHeight; }

  const scrub = $('#scrub');
  scrub.max = String(nav.total - 1);
  scrub.value = String(nav.idx);
  scrub.setAttribute('aria-valuetext', `Step ${nav.idx + 1} of ${nav.total}: ${s.trail.at(-1)?.summary ?? 'start'}`);
  $('#scrub-label').textContent = `Step ${nav.idx + 1} of ${nav.total} · ${A.branchOf(store.history).label}`;
  $('#latest').hidden = nav.atLatest;
  $('#replay').textContent = store.replaying ? 'Stop replay' : 'Replay history';

  const all = Object.values(store.history.branches);
  $('#branches').innerHTML = all.length < 2 ? '' : `<table><thead><tr><th scope="col">History</th><th scope="col">Outcome</th><th scope="col">Lands</th><th scope="col">Extra</th></tr></thead><tbody>${all.map((b) => {
    const x = summarise(b);
    const cur = b.id === store.history.current;
    return `<tr class="${cur ? 'is-current' : ''}"><th scope="row"><button class="link" data-branch="${b.id}" ${cur ? 'aria-current="true"' : ''}>${esc(x.label)}</button></th><td>${esc(x.status)}<br><small>${esc(x.route)}</small></td><td>${x.arrive}</td><td>€${fmt(x.totalExtraEUR)}</td></tr>`;
  }).join('')}</tbody></table>`;

  $('#board').innerHTML = allRoutes(s).map(({ e, it, why }) => `<li><b>${esc(it.paths.map((p) => p.join(' → ')).join(' + '))}</b><span>${money(e.totalExtraEUR)}</span><small>${esc(e.flights.join(' + '))} · arrives ${e.arrive}</small><small class="${why ? 'why' : ''}">${esc(why ?? (e.meets ? 'Fits your limits' : e.violations[0]))}</small></li>`).join('');
}

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 4800);
}

function scrollTicketIntoView() {
  if (innerWidth > 900) return;
  const stage = $('.stage');
  const r = stage.getBoundingClientRect();
  if (r.top < 0 || r.bottom > innerHeight) stage.scrollIntoView({ block: 'center', behavior: motionQuery.matches ? 'auto' : 'smooth' });
}

// ---- drawer ------------------------------------------------------------------------------------------
let drawerReturn = null;
function openAgent(focusRequest = true) {
  const d = $('#agent');
  if (d.hidden) drawerReturn = document.activeElement;
  d.hidden = false;
  $('#ask-open').setAttribute('aria-expanded', 'true');
  // Focus without scrolling, so the active trip and recommendation stay in view at the top.
  $('.drawer-body').scrollTop = 0;
  if (focusRequest && !$('#request').disabled) $('#request').focus({ preventScroll: true }); else $('#agent-close').focus({ preventScroll: true });
}
function closeAgent() {
  const d = $('#agent');
  if (d.hidden) return;
  d.hidden = true;
  $('#ask-open').setAttribute('aria-expanded', 'false');
  (drawerReturn && document.contains(drawerReturn) ? drawerReturn : $('#ask-open')).focus();
}

// ---- replay (recorded steps only) -------------------------------------------------------------------------
async function replay() {
  if (store.replaying) { store.replaying = false; return; }
  const total = current().total;
  store.replaying = true;
  for (let i = 0; i < total && store.replaying; i++) {
    store.view = i;
    render();
    await sleep(motionQuery.matches ? 150 : 700);
  }
  store.replaying = false;
  store.view = null;
  render();
}

// ---- events ------------------------------------------------------------------------------------------------
function act(name) {
  switch (name) {
    case 'review': onReview(); break;
    case 'decline': onDecline(); break;
    case 'dismiss': onDismiss(); break;
    case 'replan': ask({ event: { type: 'replan' }, reason: 'Plan with my current limits.' }); break;
    case 'open-agent': openAgent(); break;
    case 'confirm': mutate((h, now) => A.confirmPending(h, now)); ask({ text: lastRequestText(), reason: '' }); break;
    case 'keep': mutate((h, now) => A.keepPending(h, now)); ask({ event: { type: 'replan' }, reason: 'Replanning with your confirmed limits.' }); break;
    case 'guided': continueInGuided(); break;
    case 'retry': { const f = store.lastLiveFailure; ask({ text: f?.text ?? '', event: f?.event ?? null }); break; }
    case 'latest': store.replaying = false; store.view = null; render(); break;
    case 'tk-pause': ticket?.pause(); break;
    case 'tk-resume': ticket?.resume(); break;
    case 'tk-replay': ticket?.replay(); break;
    case 'tk-reprint': ticket?.reprint(); break;
    default: break;
  }
}

function bind() {
  // Sound may only start from a person's gesture: unlock on the gesture itself, before any
  // quote or booking work is awaited. Without audio the flow is unchanged, just silent.
  const unlock = () => player?.unlock();
  document.addEventListener('pointerdown', unlock, true);
  document.addEventListener('keydown', unlock, true);

  document.addEventListener('click', (e) => {
    const t = e.target.closest('button');
    if (!t || t.disabled) return;
    if (t.dataset.route) onCard(t.dataset.route);
    else if (t.dataset.zoom != null) globe?.zoom(Number(t.dataset.zoom));
    else if (t.dataset.mode) setMode(t.dataset.mode);
    else if (t.dataset.answer) { $('#request').value = t.dataset.answer; submitAsk(); }
    else if (t.dataset.branch) { store.history = { ...store.history, current: t.dataset.branch }; store.view = null; persist(); render(); }
    else if (t.dataset.pax) { ui.passenger = Number(t.dataset.pax); render(); }
    else if (t.dataset.act) act(t.dataset.act);
    else switch (t.id) {
      case 'ask-open': $('#agent').hidden ? openAgent() : closeAgent(); break;
      case 'agent-close': closeAgent(); break;
      case 'edit': case 'route-edit': case 'trip-card-edit': openTripEditor(); break;
      case 'backup': openBackup(); break;
      case 'info': openInfo(); break;
      case 'details': openDetails(); break;
      case 'close': case 'trip-cancel': closeModal(); break;
      case 'ok': approveFromReview(); break;
      case 'start-over': store.history = newHistory(); store.view = null; persist(); location.reload(); break;
      case 'print': ticket?.reprint(); break;
      case 'mute': {
        ui.muted = !ui.muted;
        t.setAttribute('aria-pressed', String(ui.muted));
        t.title = t.ariaLabel = ui.muted ? 'Unmute sound' : 'Mute sound';
        t.setAttribute('aria-label', t.title);
        player?.setMuted(ui.muted);
        persist();
        break;
      }
      case 'original': {
        ui.showOriginal = !ui.showOriginal;
        t.setAttribute('aria-pressed', String(ui.showOriginal));
        t.title = `${ui.showOriginal ? 'Hide' : 'Show'} cancelled connection on globe`;
        globe?.original(ui.showOriginal);
        break;
      }
      case 'example': { const st = current().state; $('#request').value = exampleFor(worldOf(st), st.constraints); } $('#request').focus(); updateCount(); break;
      case 'replay': replay(); break;
      case 'latest': act('latest'); break;
      case 'reset': modal('Start over?', '<p>This clears every history in this browser and starts the simulation again.</p>', 'new', '<button class="primary" id="start-over">Start over</button>'); break;
      case 'test-expire': if (!TESTING) break; mutate((h, now) => A.append(h, { type: 'expireQuote', t: now }), { allowAtCheckpoint: false }); if (ui.modal === 'review') openReview(); break;
      case 'test-stale': {
        if (!TESTING) break;
        // Deliver a late answer from an older request: it must be discarded.
        const res = A.recordOutcome(store.history, 'earlier-request', store.mode, { status: 'proposal', proposal: { optionId: 'opt-PL9-PL3', message: 'Late answer', overageEUR: 0 } }, Date.now());
        store.history = res.stale ? A.noteStale(store.history, Date.now()) : res.h;
        persist(); render();
        toast(res.stale ? 'A late response arrived and was discarded. Nothing changed.' : 'Unexpected: the late response was accepted.');
        break;
      }
      case 'test-quota': if (!TESTING) break; store.failNextLive = true; toast('The next live request will fail as if the free allowance were used up.'); break;
      default: break;
    }
  });

  document.addEventListener('change', (e) => { if (e.target.id === 'allow') $('#ok').disabled = !e.target.checked; });
  const pop = $('#pop');
  pop.addEventListener('click', (e) => {
    const b = pop.getBoundingClientRect();
    if (e.target === pop && (e.clientX < b.left || e.clientX > b.right || e.clientY < b.top || e.clientY > b.bottom)) pop.close();
  });
  pop.addEventListener('close', () => { ui.modal = null; });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#agent').hidden && !pop.open) closeAgent(); });

  $('#modes').addEventListener('keydown', (e) => {
    if (!['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
    setMode(store.mode === 'live' ? 'guided' : 'live');
    $(`[data-mode="${store.mode}"]`).focus();
  });
  $('#ask').addEventListener('submit', (e) => { e.preventDefault(); submitAsk(); });
  $('#request').addEventListener('input', updateCount);
  $('#request').addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) submitAsk(); });
  $('#scrub').addEventListener('input', (e) => {
    store.replaying = false;
    const v = Number(e.target.value);
    store.view = v >= current().total - 1 ? null : v;
    render();
  });
  $('#track').addEventListener('input', (e) => ticket?.scrub(Number(e.target.value)));
  const canvas = $('#render');
  let drag = null;
  canvas.addEventListener('pointerdown', (e) => { if (!ticket?.status().hasPaper) return; canvas.setPointerCapture(e.pointerId); drag = [e.clientX, player.frame]; });
  canvas.addEventListener('pointermove', (e) => { if (drag && Math.abs(e.clientX - drag[0]) > 2) ticket.scrub(drag[1] + ((e.clientX - drag[0]) * 460) / canvas.clientWidth); });
  canvas.addEventListener('pointerup', () => { drag = null; });
  canvas.addEventListener('pointercancel', () => { drag = null; });
  motionQuery.addEventListener('change', () => { ticket?.setReducedMotion(motionQuery.matches); globe?.setReducedMotion(motionQuery.matches); });
  // The quote countdown: expiry is rechecked every second, so an expired quote retracts the pass.
  setInterval(() => {
    const s = current().state;
    if (s.phase === 'awaitingApproval' && s.quote) { renderAside(s); renderMap(s, current()); tickValidity(); }
  }, 1000);
}

function updateCount() {
  $('#count').textContent = `${$('#request').value.length}/${LIMITS.maxRequestChars}`;
}

// ---- mounting ------------------------------------------------------------------------------------------------
function sizeTicketCanvas() {
  const canvas = $('#render');
  if (window.__standbyProofSize) return;
  const w = Math.round(Math.min(2400, Math.max(1000, canvas.clientWidth * (devicePixelRatio || 1) * 1.15)));
  if (canvas.width !== w) {
    canvas.width = w;
    canvas.height = Math.round((w * 914) / 1000);
    if (player) player.paint(player.frame);
  }
}

function paintTrack(frame) {
  const track = $('#track');
  track.value = String(Math.round(frame));
  track.style.setProperty('--p', `${(frame / LAST_FRAME) * 100}%`);
  $('#time').textContent = `${(frame / 60).toFixed(2)} S`;
}

async function mountTicket() {
  const canvas = $('#render');
  sizeTicketCanvas();
  try {
    player = await createTicketPlayer(canvas, { reducedMotion: motionQuery.matches, onPaint: paintTrack });
  } catch (err) {
    console.warn(err);
    $('#ticket-desc').textContent = 'The boarding pass could not load. Approvals and bookings still work.';
    return;
  }
  player.setScene(current().state.trip.from);
  ticket = new TicketDirector(player, {
    reducedMotion: motionQuery.matches,
    onChange: () => renderAside(current().state),
  });
  player.setMuted(ui.muted);
  $('#mute').disabled = false;
  $('#mute').setAttribute('aria-pressed', String(ui.muted));
  $('#mute').title = ui.muted ? 'Unmute sound' : 'Mute sound';
  $('#mute').setAttribute('aria-label', $('#mute').title);
  new ResizeObserver(sizeTicketCanvas).observe(canvas);
}

function mountGlobe() {
  globe = createNightGlobe({ world: $('#world'), earth: $('#earth'), routes: $('#routes'), heading: $('.heading'), tray: $('.options'), textureUrl: nightUrl, reducedMotion: motionQuery.matches, forceCanvas: new URLSearchParams(location.search).get('globe') === 'canvas' });
}

async function checkLive() {
  try {
    const r = await fetch(`${import.meta.env.BASE_URL}api/health`, { cache: 'no-store' });
    const j = r.ok && (r.headers.get('Content-Type') || '').includes('json') ? await r.json() : null;
    store.live = j?.live
      ? { checked: true, available: true, reason: '', model: j.model }
      : { checked: true, available: false, reason: 'Live AI is offline in this preview.', model: '' };
  } catch {
    store.live = { checked: true, available: false, reason: 'Live AI is offline in this preview.', model: '' };
  }
  if (store.mode === 'live' && !store.live.available) store.mode = 'guided';
  render();
}

// Input modality: menus and dialogs opened from the keyboard appear without animation.
addEventListener('keydown', (e) => { if (!e.metaKey && !e.ctrlKey) document.documentElement.dataset.input = 'key'; }, true);
addEventListener('pointerdown', () => { document.documentElement.dataset.input = 'pointer'; }, true);
load();
if (TESTING) $('#tests').hidden = false;
bind();
updateCount();
mountGlobe();
await Promise.all([document.fonts.load('600 24px Geist'), document.fonts.load('500 12px Mono')]).catch(() => {});
await mountTicket();
render();
checkLive();

window.__standby = { store, current, A, ticketStatus: () => ticket?.status(), view: () => viewOf(current().state), scene: () => player?.scene, labels: () => bookingLabels(current().state), globe: () => globe }; // for the preview test scripts
if (new URLSearchParams(location.search).has('proof')) {
  // Test-only: paint a frame of the bound ticket for comparison with Standby.html.
  window.__standby.proof = {
    paint(n, width = 1500) {
      const canvas = $('#render');
      window.__standbyProofSize = width; canvas.width = width; canvas.height = Math.round((width * 914) / 1000);
      player.stop(); player.paint(n);
      return canvas.toDataURL('image/png');
    },
  };
}
