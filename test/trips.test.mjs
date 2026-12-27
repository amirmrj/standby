// Editable journeys: every supported direction has its own recalculated world, a new trip is a
// separate simulation, and booking labels come from the booking itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { worldFor, normaliseTrip, ASIA, EUROPE, DEFAULT_TRIP, destinationsFor, utcToLocal } from '../shared/scenario.js';
import { searchFlights, initialSeats } from '../shared/engine.js';
import { newHistory } from '../shared/timeline.js';
import * as A from '../shared/actions.js';
import { bookingLabels, ticketSnapshot, routeCards, allRoutes, recommendation } from '../src/view/itinerary.js';
import { runAgent } from '../shared/harness.js';
import { createGuidedPolicy } from '../shared/guided.js';
import { validateInput } from '../worker/index.js';

const T0 = Date.UTC(2026, 11, 20, 12);
const DIRECTIONS = [...ASIA.flatMap((a) => EUROPE.map((e) => [a, e])), ...EUROPE.flatMap((e) => ASIA.map((a) => [e, a]))];

test('all eight directions are offered, and only valid pairs', () => {
  assert.equal(DIRECTIONS.length, 8);
  for (const [from, to] of DIRECTIONS) {
    assert.ok(destinationsFor(from).includes(to));
    assert.ok(normaliseTrip({ from, to, date: '2027-03-09', party: 2 }).trip);
  }
  assert.match(normaliseTrip({ from: 'HND', to: 'ICN', date: '2027-03-09', party: 2 }).error, /London or Paris/);
  assert.match(normaliseTrip({ from: 'LHR', to: 'CDG', date: '2027-03-09', party: 2 }).error, /Tokyo or Seoul/);
  assert.match(normaliseTrip({ from: 'HND', to: 'LHR', date: '2027-03-09', party: 7 }).error, /1 to 6/);
  assert.match(normaliseTrip({ from: 'HND', to: 'LHR', date: '2027-02-30', party: 2 }).error, /date/);
});

test('each direction has its own times, fares and seats, never relabelled Tokyo data', () => {
  const base = worldFor(DEFAULT_TRIP);
  const sig = (w) => JSON.stringify(w.flights.map((f) => [f.depUtc, f.arrUtc, f.fareEUR ?? f.extraEUR, f.seats]));
  const seen = new Set([sig(base)]);
  for (const [from, to] of DIRECTIONS) {
    const w = worldFor({ from, to, date: '2027-03-09', party: 2 });
    assert.equal(w.origin, from); assert.equal(w.destination, to);
    for (const f of w.flights) assert.ok(f.arrUtc > f.depUtc, `${f.id} arrives after it departs`);
    // Every option starts at the origin and ends at the destination.
    for (const o of w.options) for (const ids of o.legs) {
      assert.equal(w.flightById[ids[0]].from, from);
      assert.equal(w.flightById[ids.at(-1)].to, to);
      for (let i = 1; i < ids.length; i++) assert.ok(w.flightById[ids[i]].depUtc - w.flightById[ids[i - 1]].arrUtc >= w.minConnectMinutes * 6e4, 'connections are legal');
    }
    assert.ok(w.flightById[w.cancelledId].status === 'cancelled');
    if (from === 'HND' && to === 'LHR') continue;
    const s = sig(w);
    assert.ok(!seen.has(s), `${from}-${to} is recalculated`);
    seen.add(s);
  }
});

test('the default trip reproduces the original Tokyo scenario', () => {
  const s = A.headState(newHistory(T0));
  assert.deepEqual(s.trip, DEFAULT_TRIP);
  assert.deepEqual(routeCards(s).map((c) => [c.title, c.cost, c.note]), [['Dubai', '€140', '€60 under'], ['Helsinki', '€235', '€35 over'], ['Doha', '€320', '€120 over']]);
  assert.equal(s.constraints.arriveBy, '10:00');
  assert.equal(s.constraints.arriveByDate, '2027-03-10');
  assert.equal(s.constraints.maxExtraTotalEUR, 200);
});

test('Doha at €320 with a €200 limit needs an explicit exception, then labels come from the booking', () => {
  let h = newHistory(T0);
  h = A.select(h, 'opt-PL9-PL3', T0 + 1).h;
  assert.equal(A.headState(h).quote.overageEUR, 120);
  const without = A.approve(h, { exceptionAccepted: false }, T0 + 2);
  assert.notEqual(A.headState(without.h).phase, 'issued');
  h = A.approve(h, { exceptionAccepted: true }, T0 + 3).h;
  const s = A.headState(h);
  assert.equal(s.phase, 'issued');
  assert.deepEqual(bookingLabels(s), { title: 'Rebooked via Doha', seats: '2 seats booked', budget: '€120 over budget · approved', over: true });
  // Remaining inventory is separate from the booking: two seats fewer on each Doha leg.
  const w = worldFor(s.trip);
  for (const id of ['PL9', 'PL3']) assert.equal(s.seats[id], w.flightById[id].seats - 2);
});

test('Seoul to Paris for three, swapped, rejects a two-seat option and issues a valid pass', () => {
  let h = newHistory(T0);
  h = A.select(h, 'opt-SA801-SA11', T0 + 1).h; // an open quote on the Tokyo trip
  let r = A.setTrip(h, { from: 'ICN', to: 'CDG', date: '2027-03-09', party: 3 }, null, T0 + 2);
  assert.ok(r.newTrip);
  h = r.h;
  let s = A.headState(h);
  assert.equal(s.phase, 'idle');
  assert.equal(s.quote, null, 'the old quote is void');
  assert.equal(s.trip.party, 3);
  assert.equal(s.constraints.maxExtraTotalEUR, 300);

  h = A.setTrip(h, { from: 'CDG', to: 'ICN', date: '2027-03-09', party: 3 }, null, T0 + 3).h;
  s = A.headState(h);
  assert.equal(s.trip.from, 'CDG');
  const routes = allRoutes(s);
  const two = routes.find((x) => x.e.seatsMin === 2);
  assert.ok(two, 'a route with only two seats exists for this trip');
  assert.equal(two.why, 'Only 2 seats');
  r = A.select(h, two.e.optionId, T0 + 4);
  assert.ok(r.seatsLost || r.blocked || r.ignored, 'a two-seat option is never quoted for three');
  assert.notEqual(A.headState(r.h).phase, 'awaitingApproval');
  h = r.h;

  const rec = recommendation(A.headState(h));
  assert.ok(rec.optionId);
  h = A.select(h, rec.optionId, T0 + 5).h;
  s = A.headState(h);
  assert.equal(s.phase, 'awaitingApproval');
  h = A.approve(h, { exceptionAccepted: s.quote.overageEUR > 0, quoteId: s.quote.quoteId }, T0 + 6).h;
  s = A.headState(h);
  assert.equal(s.phase, 'issued');
  assert.equal(bookingLabels(s).seats, '3 seats booked');
  const snap = ticketSnapshot(s, { now: T0 + 7 });
  assert.equal(snap.origin, 'CDG');
  assert.equal(snap.fields.originCode, 'CDG');
  assert.equal(snap.fields.destinationCode, 'ICN');
  assert.equal(snap.fields.partySize, '03');
  // Every traveller has a seat on every leg, and no seat is shared.
  for (const legs of [Object.values(s.booking.seats)]) {
    const codes = legs.flatMap((m) => Object.entries(m).map(([f, c]) => `${f}:${c}`));
    assert.equal(new Set(codes).size, codes.length);
    for (const m of legs) assert.ok(Object.values(m).every(Boolean));
  }
});

test('an issued pass stays in history; New trip on the same journey starts fresh only when asked', () => {
  let h = newHistory(T0);
  h = A.select(h, 'opt-BO72-BO1311', T0 + 1).h;
  h = A.approve(h, { exceptionAccepted: true }, T0 + 2).h;
  assert.equal(A.headState(h).phase, 'issued');
  const events = A.branchOf(h).events.length;
  assert.equal(A.setTrip(h, DEFAULT_TRIP, null, T0 + 3).ignored, 'same', 'no accidental restart');
  h = A.setTrip(h, DEFAULT_TRIP, null, T0 + 3, { fresh: true }).h;
  const s = A.headState(h);
  assert.equal(s.phase, 'idle');
  assert.equal(s.booking.status, 'fallback');
  assert.ok(s.trail.some((t) => t.kind === 'trip' && t.summary.includes('stays in history')));
  assert.ok(A.branchOf(h).events.length > events, 'the issued steps are still recorded before the new trip');
});

test('a pending agent answer from the previous trip is discarded', async () => {
  let h = newHistory(T0);
  h = A.startTurn(h, { turnId: 'old', mode: 'guided', text: '' }, T0 + 1);
  h = A.setTrip(h, { from: 'ICN', to: 'LHR', date: '2027-03-09', party: 2 }, null, T0 + 2).h;
  const late = A.recordOutcome(h, 'old', 'guided', { status: 'proposal', proposal: { optionId: 'opt-PL9-PL3', message: 'late', overageEUR: 0 } }, T0 + 3);
  assert.ok(late.stale);
  assert.equal(A.headState(h).proposal, null);
});

test('the guided agent plans for the active trip', async () => {
  const trip = { from: 'ICN', to: 'CDG', date: '2027-03-09', party: 3 };
  const w = worldFor(trip);
  const out = await runAgent({ w, policy: createGuidedPolicy('', w), confirmed: w.defaults, seats: initialSeats(w), event: { type: 'replan' }, source: 'rules' });
  assert.equal(out.status, 'proposal');
  assert.ok(w.optionById[out.proposal.optionId], 'proposes an option of this trip');
  const e = searchFlights(w, initialSeats(w), w.defaults).find((r) => r.optionId === out.proposal.optionId);
  assert.ok(e.seatsMin >= 3);
});

test('the Worker validates the trip and rebuilds its world', () => {
  const v = validateInput({ text: 'hi', trip: { from: 'ICN', to: 'CDG', date: '2027-03-09', party: 3 } });
  assert.equal(v.w.origin, 'ICN');
  assert.equal(v.w.pax, 3);
  assert.equal(validateInput({ text: 'hi', trip: { from: 'HND', to: 'ICN', date: '2027-03-09', party: 2 } }).error, 'bad_trip');
  assert.equal(validateInput({ text: 'hi' }).w.origin, 'HND');
});

test('local dates follow each airport, across daylight saving changes', () => {
  // Europe moves its clocks on 28 March 2027; Tokyo and Seoul do not.
  const before = worldFor({ from: 'LHR', to: 'HND', date: '2027-03-27', party: 1 });
  const after = worldFor({ from: 'LHR', to: 'HND', date: '2027-03-29', party: 1 });
  const dep = (w) => w.flightById[w.fallback[0]];
  assert.equal(utcToLocal('LHR', dep(before).depUtc).hhmm, utcToLocal('LHR', dep(after).depUtc).hhmm, 'the same local departure time');
  assert.equal(dep(before).depUtc + 2 * 864e5 - dep(after).depUtc, 3600e3, 'one hour less of UTC offset after the change');
});
