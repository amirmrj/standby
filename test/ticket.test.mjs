import { test } from 'node:test';
import assert from 'node:assert/strict';

// Deterministic 60 fps clock. The fake player uses the same playTo algorithm as rive-player.js
// (and player.html) and the real ticketAudio.mjs, so frame timing and audio lead-in are exercised.
let now = 0;
const frames = [];
globalThis.performance = { now: () => now };
globalThis.requestAnimationFrame = (fn) => { frames.push(fn); return frames.length; };
globalThis.cancelAnimationFrame = () => {};
globalThis.window = {}; // no AudioContext: sound helpers run their timing logic silently
function advance(ms, step = 1000 / 60) {
  for (let t = 0; t < ms; t += step) { now += step; for (const f of frames.splice(0)) f(now); }
}

const { createTicketAudio } = await import('../src/ticket/standby/ticketAudio.mjs');
const { TicketDirector, HOLD, END } = await import('../src/ticket/director.js');
const { ticketSnapshot, ticketFields, itinerary: itineraryW, viewOf, routeCards, BLANK_FIELDS, FIELD_KEYS } = await import('../src/view/itinerary.js');
const { initialState, apply } = await import('../shared/timeline.js');
const { assignSeats: assignSeatsW, initialSeats: initialSeatsW, fallbackSeatMap: fallbackSeatMapW } = await import('../shared/engine.js');
const { utcToLocal, worldFor } = await import('../shared/scenario.js');
const W = worldFor();
const FLIGHTS = W.flights, OPTIONS = W.options, FALLBACK_ID = W.fallbackId;
const assignSeats = (id, seats) => assignSeatsW(W, id, seats);
const initialSeats = () => initialSeatsW(W);
const fallbackSeatMap = () => fallbackSeatMapW(W);
const itinerary = (id, opts) => itineraryW(W, id, opts);
const fieldsOf = (id, opts = {}, passenger = 0) => ticketFields(itinerary(id, opts), passenger);

function fakePlayer() {
  const sound = createTicketAudio(new ArrayBuffer(8));
  const log = { paints: [], texts: [], plays: [], stops: 0 };
  let frame = 0, playing = 0, token = 0, reduce = false;
  const origPlay = sound.play, origStop = sound.stop;
  sound.play = (a, b) => { const lead = origPlay(a, b); log.plays.push({ from: a, to: b, lead }); return lead; };
  sound.stop = () => { log.stops++; origStop(); };
  function paint(t) { frame = Math.min(END, Math.max(0, t)); log.paints.push(frame); }
  function stop() { playing = 0; token++; sound.stop(); }
  function playTo(target, speed = 1, next) {
    stop();
    const lead = reduce ? 0 : sound.play(frame, target);
    const ticket = token, start = frame, began = performance.now() + lead;
    function tick(t) {
      if (ticket !== token) return;
      const duration = Math.abs(target - start) / (0.06 * speed);
      const k = duration && !reduce ? Math.min(1, Math.max(0, t - began) / duration) : 1;
      if (k === 1) { playing = 0; paint(target); if (next) next(); return; }
      playing = requestAnimationFrame(tick); paint(start + (target - start) * k);
    }
    tick(performance.now());
  }
  return {
    log, get frame() { return frame; }, get playing() { return Boolean(playing); },
    paint, playTo, stop, setText(f) { log.texts.push({ ...f, atFrame: frame }); }, setReducedMotion(v) { reduce = v; },
  };
}

const offer = (id) => ({ key: id, optionId: id, confirmed: false, fields: fieldsOf(id) });
const issued = (id, cents) => ({ key: id, optionId: id, confirmed: true, fields: fieldsOf(id, { totalCents: cents, confirmed: true, seatMap: assignSeats(id, initialSeats()) }) });

function make(opts = {}) {
  const p = fakePlayer();
  const events = [];
  const d = new TicketDirector(p, { onIssued: (i) => events.push(i), ...opts });
  return { p, d, events };
}

test('a new offer prints 0 to 112 at 1x and holds; rerenders do not restart it', () => {
  const { p, d } = make();
  d.show(offer('opt-BO72-BO1311'));
  advance(112 / 0.06 / 2);
  assert.ok(p.frame > 40 && p.frame < 80, `halfway at ${p.frame}`);
  d.show(offer('opt-BO72-BO1311')); // incidental rerender
  advance(1200);
  assert.equal(p.frame, HOLD);
  assert.equal(p.playing, false);
  advance(5000);
  assert.equal(p.frame, HOLD, 'holds at 112 indefinitely');
  assert.deepEqual(p.log.plays.map((x) => [x.from, x.to]), [[0, HOLD]]);
  assert.equal(p.log.texts.at(-1).total, '€235 total');
});

test('only a confirmed snapshot continues 112 to 310, with the 4-frame chime lead, without pauses', () => {
  const { p, d, events } = make();
  d.show(offer('opt-BO72-BO1311'));
  advance(2000);
  d.show(issued('opt-BO72-BO1311', 23500));
  const issue = p.log.plays.at(-1);
  assert.deepEqual([issue.from, issue.to], [HOLD, END]);
  assert.ok(Math.abs(issue.lead - (4 * 1000) / 60) < 1e-9, 'four-frame lead for the confirmation chime');
  assert.equal(p.log.texts.at(-1).total, '€235 total', 'confirmed snapshot is on paper before continuing');
  assert.ok(p.log.texts.every((x) => x.atFrame <= HOLD), 'text never changes after the hold');
  const seen = [];
  for (let i = 0; i < 260; i++) { advance(1000 / 60); seen.push(p.frame); }
  assert.equal(p.frame, END);
  const firstMove = seen.findIndex((f) => f > HOLD);
  assert.ok(firstMove >= 3 && firstMove <= 5, `starts after the lead-in (${firstMove})`);
  for (let i = firstMove + 1; i < seen.length && seen[i] < END; i++) assert.ok(seen[i] > seen[i - 1], 'no pause on the way to 310');
  assert.deepEqual(events, [{ instant: false }]);
});

test('approving while the paper is still printing finishes 0 -> 112, then 112 -> 310', () => {
  const { p, d } = make();
  d.show(offer('opt-SA801-SA11'));
  advance(400);
  assert.ok(p.frame < HOLD);
  d.show(issued('opt-SA801-SA11', 14000));
  advance(6000);
  assert.equal(p.frame, END);
  assert.deepEqual(p.log.plays.slice(-2).map((x) => [x.to]), [[HOLD], [END]]);
});

test('decline or withdrawal retracts at 1.8x, silently, and clears the offer text at 0', () => {
  const { p, d } = make();
  d.show(offer('opt-BO72-BO1311'));
  advance(2000);
  d.show(null);
  assert.equal(p.log.plays.at(-1).lead, 0);
  advance(112 / (0.06 * 1.8) / 2);
  assert.ok(p.frame > 30 && p.frame < 80, `reversing at ${p.frame}`);
  assert.equal(p.log.texts.at(-1).total, '€235 total', 'old text stays while retracting');
  advance(800);
  assert.equal(p.frame, 0);
  assert.deepEqual({ ...p.log.texts.at(-1), atFrame: undefined }, { ...BLANK_FIELDS, atFrame: undefined });
});

test('a different offer retracts the old paper before binding and printing the next', () => {
  const { p, d } = make();
  d.show(offer('opt-SA801-SA11'));
  advance(2000);
  d.show(offer('opt-BO72-BO1311'));
  advance(300);
  assert.equal(p.log.texts.at(-1).connection, 'VIA DXB', 'still the old route while retracting');
  advance(1000);
  const bound = p.log.texts.at(-1);
  assert.equal(bound.connection, 'VIA HEL');
  assert.equal(bound.atFrame, 0, 'new text bound only at frame 0');
  advance(2000);
  assert.equal(p.frame, HOLD);
});

test('a pending offer can never be scrubbed into issued frames; a confirmed pass can', () => {
  const { p, d } = make();
  d.show(offer('opt-BO72-BO1311'));
  advance(2000);
  d.scrub(300);
  assert.equal(p.frame, HOLD);
  d.scrub(50);
  assert.equal(p.frame, 50);
  assert.equal(d.status().paused, true);
  d.show(offer('opt-BO72-BO1311')); // rerender while scrubbed: stays put
  assert.equal(p.frame, 50);
  d.resume();
  advance(1200);
  assert.equal(p.frame, HOLD);
  d.show(issued('opt-BO72-BO1311', 23500));
  advance(4000);
  d.scrub(200);
  assert.equal(p.frame, 200);
  d.scrub(400);
  assert.equal(p.frame, END);
});

test('pause and resume continue from the current frame; replay starts at 154; reprint prints in two passes', () => {
  const { p, d, events } = make();
  d.show(offer('opt-BO72-BO1311'));
  advance(2000);
  d.show(issued('opt-BO72-BO1311', 23500));
  advance(1000);
  d.pause();
  const at = p.frame;
  advance(1000);
  assert.equal(p.frame, at, 'paused');
  d.resume();
  assert.equal(p.log.plays.at(-1).from, at, 'sound resumes from the current frame');
  advance(4000);
  assert.equal(p.frame, END);
  d.replay();
  assert.equal(p.log.plays.at(-1).from, 154);
  advance(3000);
  assert.equal(p.frame, END);
  d.reprint();
  advance(2100);
  assert.equal(p.log.plays.at(-1).from, HOLD);
  advance(3500);
  assert.equal(p.frame, END);
  assert.equal(events.filter((e) => !e.replay).length, 1, 'only the real issue hands off to the globe');
});

test('history navigation and reduced motion jump silently to the recorded pose', () => {
  const { p, d } = make();
  d.show(issued('opt-BO72-BO1311', 23500), { animate: false });
  assert.equal(p.frame, END);
  assert.equal(p.log.plays.length, 0);
  d.show(offer('opt-SA801-SA11'), { animate: false });
  assert.equal(p.frame, HOLD);
  assert.equal(p.log.texts.at(-1).connection, 'VIA DXB');
  const r = make({ reducedMotion: true });
  r.p.setReducedMotion(true);
  r.d.show(offer('opt-BO72-BO1311'));
  assert.equal(r.p.frame, HOLD);
  r.d.show(issued('opt-BO72-BO1311', 23500));
  assert.equal(r.p.frame, END);
  assert.equal(r.p.log.plays.length, 0);
  assert.deepEqual(r.events, [{ instant: true }]);
});

// ---- itinerary adapter: one source for ticket, globe, cards and dialogs --------------
function stateWith(events) {
  let s = initialState();
  for (const ev of events) s = apply(s, ev);
  return s;
}

test('fields bind all 15 keys from the itinerary, with local times, rollover and no invented seats', () => {
  const f = fieldsOf('opt-BO72-BO1311', { totalCents: 23500 });
  assert.deepEqual(Object.keys(f), FIELD_KEYS);
  assert.equal(FIELD_KEYS.length, 15);
  assert.deepEqual(f, {
    originCode: 'HND', originName: 'Tokyo Haneda', destinationCode: 'LHR', destinationName: 'London Heathrow',
    connection: 'VIA HEL', departureTime: '20:50', departureDate: 'Tue 9 Mar', arrivalTime: '07:45', arrivalDate: 'Wed 10 Mar',
    partySize: '02', partyNote: 'Together', flightNumbers: 'BO 72   /   BO 1311', total: '€235 total', seat1: '', seat2: '',
  });
  const dxb = fieldsOf('opt-SA801-SA11', { totalCents: 14000 });
  assert.equal(dxb.connection, 'VIA DXB');
  assert.equal(dxb.departureTime, '19:55');
  assert.equal(dxb.arrivalTime, '08:20');
  assert.equal(dxb.flightNumbers, 'SA 801   /   SA 11');
  assert.equal(dxb.total, '€140 total');
  const nonstop = fieldsOf('opt-NJ1');
  assert.equal(nonstop.connection, 'NONSTOP');
  assert.equal(nonstop.flightNumbers, 'NJ 1');
  assert.deepEqual(ticketFields(itinerary('no-such-option')), BLANK_FIELDS);
});

test('seats print only once confirmed, and only when each traveller keeps one seat on every leg', () => {
  const seatMap = assignSeats('opt-BO72-BO1311', initialSeats());
  assert.deepEqual(seatMap, { p1: { BO72: '12A', BO1311: '12A' }, p2: { BO72: '12B', BO1311: '12B' } });
  const it = itinerary('opt-BO72-BO1311', { seatMap, confirmed: true });
  assert.deepEqual([ticketFields(it).seat1, ticketFields(it).seat2], ['12A', '12B']);
  assert.deepEqual(it.groups[0].legs.map((l) => l.seats), [['12A', '12B'], ['12A', '12B']]);
  // Different seats on each leg: the flight details list them by leg, the ticket leaves the box empty.
  const mixed = { p1: { BO72: '12A', BO1311: '18C' }, p2: { BO72: '12B', BO1311: '18D' } };
  const m = ticketFields(itinerary('opt-BO72-BO1311', { seatMap: mixed, confirmed: true }));
  assert.deepEqual([m.seat1, m.seat2], ['', '']);
  // Unconfirmed: never shown, even if a map is passed.
  assert.equal(ticketFields(itinerary('opt-BO72-BO1311', { seatMap })).seat1, '');
});

test('every assignment uses real open seats, never shares a seat, and keeps the passengers\' own seats', () => {
  for (const f of FLIGHTS) assert.ok(f.seatPlan.length >= f.seats, `${f.id} seat plan covers its ${f.seats} seats`);
  const seats = initialSeats();
  for (const o of OPTIONS) {
    const map = assignSeats(o.id, seats);
    const legs = o.kind === 'split' ? o.legs.map((ids, i) => [i, ids]) : [[null, o.legs[0]]];
    for (const [who, ids] of legs) for (const id of ids) {
      const codes = Object.entries(map).filter(([p], i) => who === null || i === who).map(([, m]) => m[id]);
      const real = codes.filter(Boolean);
      assert.equal(new Set(real).size, real.length, `${o.id} ${id}: no shared seats`);
      const f = FLIGHTS.find((x) => x.id === id);
      for (const c of real) assert.ok(f.seatPlan.includes(c) || ['31A', '31B'].includes(c), `${id} ${c} is a real open seat`);
    }
  }
  assert.deepEqual(fallbackSeatMap(), { p1: { NJ52: '31A', NJ1985: '14A' }, p2: { NJ52: '31B', NJ1985: '14B' } });
});

test('local dates and overnight arrivals come from UTC and each airport\'s offset', () => {
  const hel = itinerary('opt-BO72-BO1311');
  const [a, b] = hel.groups[0].legs;
  assert.equal(a.dep.date, 'Tue 9 Mar');
  assert.equal(a.arr.date, 'Wed 10 Mar', 'overnight arrival into Helsinki');
  assert.equal(hel.groups[0].layovers[0].city, 'HEL');
  assert.equal(hel.groups[0].layovers[0].minutes, Math.round((b.dep.utc - a.arr.utc) / 6e4));
  for (const f of FLIGHTS) {
    const d = utcToLocal(f.from, f.depUtc), r = utcToLocal(f.to, f.arrUtc);
    assert.match(d.date, /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d{1,2} [A-Z][a-z]{2}$/);
    assert.ok(f.arrUtc > f.depUtc && r.hhmm.length === 5);
  }
  assert.equal(itinerary(FALLBACK_ID).label, 'Backup via Istanbul');
});

test('a split itinerary shows one traveller at a time and never implies shared flights', () => {
  const id = 'split-NJ640-NJ641+NJ642-NJ643';
  const it = itinerary(id);
  assert.equal(it.split, true);
  const a = ticketFields(it, 0), b = ticketFields(it, 1);
  assert.equal(a.partySize, '01');
  assert.equal(a.partyNote, 'Traveller 1');
  assert.equal(b.partyNote, 'Traveller 2');
  assert.equal(a.flightNumbers, 'NJ 640   /   NJ 641');
  assert.equal(b.flightNumbers, 'NJ 642   /   NJ 643');
  assert.notEqual(a.connection, b.connection);
  const seatMap = assignSeats(id, initialSeats());
  const c = ticketFields(itinerary(id, { seatMap, confirmed: true }), 0);
  assert.equal(c.seat2, '', 'a split pass never shows a second traveller\'s seat');
});

test('snapshots follow the real state: quote total, confirmed booking, expiry, decline and invalidation', () => {
  const t = 1000;
  const quote = { quoteId: 'Q1', optionId: 'opt-BO72-BO1311', totalExtraCents: 23500, totalExtraEUR: 235, overageEUR: 35, expiresAt: t + 300000 };
  const s1 = stateWith([{ type: 'focus', optionId: 'opt-BO72-BO1311' }, { type: 'quote', quote }]);
  const q = ticketSnapshot(s1, { now: t });
  assert.equal(q.confirmed, false);
  assert.equal(q.fields.total, '€235 total');
  assert.equal(q.fields.seat1, '');
  assert.equal(ticketSnapshot(s1, { now: t + 300001 }), null, 'expired quote retracts');
  assert.equal(viewOf(s1, { now: t + 300001 }).kind, 'backup');
  assert.equal(ticketSnapshot(apply(s1, { type: 'decline' }), { now: t }), null, 'decline retracts');
  const booking = { status: 'issued', optionId: 'opt-BO72-BO1311', totalExtraCents: 23500, seats: assignSeats('opt-BO72-BO1311', initialSeats()) };
  const c = ticketSnapshot({ ...s1, phase: 'issued', quote: null, booking }, { now: t });
  assert.equal(c.confirmed, true);
  assert.equal(c.key, q.key, 'the confirmed pass continues the same paper');
  assert.deepEqual([c.fields.seat1, c.fields.seat2], ['12A', '12B']);
  assert.ok(c.itinerary.includes('seats 12A and 12B'));
  assert.equal(ticketSnapshot(stateWith([]), { now: t }), null);
});

test('route cards come from the same evaluation, and keep the route that just lost its seats in view', () => {
  const s0 = stateWith([]);
  const cards = routeCards(s0);
  assert.deepEqual(cards.map((c) => [c.title, c.cost, c.note]), [['Dubai', '€140', '€60 under'], ['Helsinki', '€235', '€35 over'], ['Doha', '€320', '€120 over']]);
  const lost = stateWith([{ type: 'focus', optionId: 'opt-SA801-SA11' }, { type: 'seats', flightId: 'SA11', seats: 1 }, { type: 'withdrawn', optionId: 'opt-SA801-SA11', reason: 'only 1 seat left' }]);
  const dxb = routeCards(lost).find((c) => c.optionId === 'opt-SA801-SA11');
  assert.ok(dxb && !dxb.selectable);
  assert.match(dxb.note, /Seats gone|Only 1 seat/);
});
