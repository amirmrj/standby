// One adapter from Standby's validated state to everything the interface shows: route cards,
// globe paths, price, flight details, confirmation, booking labels, the ticket's 15 fields and the
// accessible descriptions. Nothing here decides anything; it only reads engine and timeline state
// for the active trip's world.
import { AIRPORTS, utcToLocal, groupsOf, formatDateKey } from '../../shared/scenario.js';
import { evaluate, searchFlights, fmt } from '../../shared/engine.js';
import { worldOf } from '../../shared/timeline.js';

export const FIELD_KEYS = ['originCode', 'originName', 'destinationCode', 'destinationName', 'connection', 'departureTime', 'departureDate', 'arrivalTime', 'arrivalDate', 'partySize', 'partyNote', 'flightNumbers', 'total', 'seat1', 'seat2'];
export const BLANK_FIELDS = Object.fromEntries(FIELD_KEYS.map((k) => [k, '']));

export const money = (eur) => `€${fmt(eur)}`;
export const people = (n) => `${n} traveller${n === 1 ? '' : 's'}`;
export const partyWord = (n) => ['', 'one', 'two', 'three', 'four', 'five', 'six'][n] ?? String(n);
export const forGroup = (n) => (n === 1 ? 'for one' : `for ${partyWord(n)}`);
export const city = (code) => AIRPORTS[code]?.city ?? code;
export const duration = (min) => `${Math.floor(min / 60)}h ${String(min % 60).padStart(2, '0')}m`;
export { worldOf, formatDateKey };

const stamp = (code, utc) => { const l = utcToLocal(code, utc); return { time: l.hhmm, date: l.date, dateKey: l.dateKey, utc }; };
const travellerLabel = (who, w) => {
  const idx = who.map((p) => w.passengers.indexOf(p) + 1);
  return idx.length === 1 ? `Traveller ${idx[0]}` : `Travellers ${idx[0]}–${idx.at(-1)}`;
};

/** Which option the interface is about right now, or null when only the fallback is held. */
export function activeOptionId(s) {
  if (s.phase === 'issued') return s.booking.optionId;
  if (s.phase === 'awaitingApproval' && s.quote) return s.quote.optionId;
  if (s.phase === 'offered') return s.focus ?? s.proposal?.optionId ?? null;
  return null;
}

/**
 * The itinerary for one option in a trip's world. `seatMap` is { passengerId: { flightId: code } }
 * and is only given for a confirmed booking or the held fallback; otherwise seats are unassigned.
 */
export function itinerary(w, optionId, { totalCents, seatMap = null, confirmed = false } = {}) {
  const o = w?.optionById[optionId];
  if (!o) return null;
  const F = w.flightById;
  const split = o.kind === 'split';
  const groups = groupsOf(w, o).map(({ who, flightIds }) => {
    const legs = flightIds.map((id) => {
      const f = F[id];
      return {
        flightId: id, number: f.number, origin: f.from, dest: f.to,
        dep: stamp(f.from, f.depUtc), arr: stamp(f.to, f.arrUtc),
        minutes: Math.round((f.arrUtc - f.depUtc) / 6e4),
        seats: who.map((p) => seatMap?.[p.id]?.[id] || ''),
      };
    });
    const layovers = legs.slice(1).map((l, i) => ({ city: l.origin, minutes: Math.round((l.dep.utc - legs[i].arr.utc) / 6e4) }));
    return {
      travellers: who.map((p) => ({ id: p.id, label: `Traveller ${w.passengers.indexOf(p) + 1}` })),
      label: travellerLabel(who, w),
      size: who.length,
      legs, layovers,
      path: [legs[0].origin, ...legs.map((l) => l.dest)],
      via: legs.slice(0, -1).map((l) => l.dest),
      depart: legs[0].dep, arrive: legs.at(-1).arr,
      minutes: Math.round((legs.at(-1).arr.utc - legs[0].dep.utc) / 6e4),
      extraCents: flightIds.reduce((sum, id) => sum + F[id].extraPerPaxCents * who.length, 0),
    };
  });
  const isFallback = optionId === w.fallbackId;
  const computed = isFallback ? 0 : groups.reduce((sum, g) => sum + g.extraCents, 0);
  const cents = totalCents ?? computed;
  const arrive = groups.map((g) => g.arrive).sort((a, b) => b.utc - a.utc)[0];
  const depart = groups.map((g) => g.depart).sort((a, b) => a.utc - b.utc)[0];
  const vias = [...new Set(groups.flatMap((g) => g.via))];
  const label = isFallback ? 'Backup via Istanbul'
    : split ? `Split via ${vias.map(city).join(' and ') || 'nonstop'}`
    : vias.length ? `Via ${vias.map(city).join(' and ')}` : 'Nonstop';
  const title = split ? groups.map((g) => (g.via.length ? g.via.map(city).join(' + ') : 'Nonstop')).join(' + ') : vias.length ? vias.map(city).join(' + ') : 'Nonstop';
  const seatsAssigned = Boolean(seatMap) && groups.every((g) => g.legs.every((l) => l.seats.every(Boolean)));
  return {
    optionId, kind: o.kind, split, isFallback, confirmed,
    from: w.origin, to: w.destination, party: w.pax, label, title, vias,
    groups, paths: groups.map((g) => g.path), depart, arrive,
    totalCents: cents, totalEUR: cents / 100,
    perPersonEUR: split ? null : cents / 100 / w.pax,
    seatsAssigned,
    seatsKnown: Boolean(seatMap),
  };
}

/** Seat box text for a group: a real block only when everyone keeps one seat on every leg. */
function seatBlock(g) {
  const perTraveller = g.travellers.map((_, k) => {
    const codes = g.legs.map((l) => l.seats[k]);
    return codes.every((c) => c && c === codes[0]) ? codes[0] : '';
  });
  if (!perTraveller.length || perTraveller.some((c) => !c)) return ['', ''];
  if (perTraveller.length <= 2) return [perTraveller[0], perTraveller[1] ?? ''];
  // Three or more: a range only when they are consecutive seats in one row.
  const parsed = perTraveller.map((c) => c.match(/^(\d+)([A-K])$/));
  const row = parsed[0]?.[1];
  const letters = 'ABCDEFGHJK';
  const consecutive = parsed.every((m, i) => m && m[1] === row && letters.indexOf(m[2]) === letters.indexOf(parsed[0][2]) + i);
  return consecutive ? [perTraveller[0], `to ${perTraveller.at(-1)}`] : [perTraveller[0], `+${perTraveller.length - 1}`];
}

/** The 15 ticket strings for one group's view of an itinerary. Missing values stay blank. */
export function ticketFields(it, group = 0) {
  if (!it) return { ...BLANK_FIELDS };
  const g = it.groups[Math.min(group, it.groups.length - 1)];
  const [seat1, seat2] = it.confirmed ? seatBlock(g) : ['', ''];
  return {
    originCode: g.path[0],
    originName: AIRPORTS[g.path[0]].name,
    destinationCode: g.path.at(-1),
    destinationName: AIRPORTS[g.path.at(-1)].name,
    connection: g.via.length ? `VIA ${g.via.join(' / ')}` : 'NONSTOP',
    departureTime: g.depart.time,
    departureDate: g.depart.date,
    arrivalTime: g.arrive.time,
    arrivalDate: g.arrive.date,
    partySize: String(g.size).padStart(2, '0'),
    partyNote: it.split ? g.label : g.size === 1 ? 'Solo' : 'Together',
    flightNumbers: g.legs.map((l) => l.number).join('   /   '),
    total: `${money(it.totalEUR)} total`,
    seat1, seat2,
  };
}

/** Plain-language itinerary for screen readers and the ticket description. */
export function describeItinerary(it) {
  if (!it) return '';
  const parts = it.groups.map((g) => {
    const who = it.split ? `${g.label}: ` : '';
    const legs = g.legs.map((l) => `${l.number} ${city(l.origin)} ${l.dep.date} ${l.dep.time} to ${city(l.dest)} ${l.arr.date} ${l.arr.time}${l.seats.some(Boolean) ? `, seat${l.seats.length > 1 ? 's' : ''} ${l.seats.filter(Boolean).join(' and ')}` : ''}`);
    return who + legs.join('; then ');
  });
  return `${parts.join('. ')}. ${money(it.totalEUR)} extra in total${it.seatsKnown ? '' : '. Seats are assigned when the booking is confirmed'}.`;
}

/** The itinerary behind the current state, plus what the interface needs to say about it. */
export function viewOf(s, { now = Date.now() } = {}) {
  const w = worldOf(s);
  const id = activeOptionId(s);
  const expired = s.phase === 'awaitingApproval' && s.quote && s.quote.expiresAt <= now;
  if (!id || expired) {
    const it = itinerary(w, w.fallbackId, { seatMap: s.booking.status === 'fallback' ? s.booking.seats : null });
    return { kind: 'backup', w, it, optionId: null, eval: null };
  }
  const confirmed = s.phase === 'issued';
  const totalCents = confirmed ? s.booking.totalExtraCents : s.quote?.optionId === id ? s.quote.totalExtraCents : undefined;
  const it = itinerary(w, id, { totalCents, seatMap: confirmed ? s.booking.seats ?? null : null, confirmed });
  const ev = evaluate(w, id, s.seats, s.constraints, s.withdrawn);
  return { kind: confirmed ? 'confirmed' : s.quote?.optionId === id ? 'quote' : 'offer', w, it, optionId: id, eval: ev };
}

/** What the ticket prints: null when nothing is on paper. */
export function ticketSnapshot(s, { passenger = 0, now = Date.now() } = {}) {
  const v = viewOf(s, { now });
  if (v.kind === 'backup') return null;
  const split = v.it.split;
  const p = split ? Math.min(passenger, v.it.groups.length - 1) : 0;
  return {
    // A different trip is different paper, even if an option id happened to repeat.
    key: `${s.trip.from}-${s.trip.to}-${s.trip.date}-${s.trip.party}|${v.optionId}`,
    optionId: v.optionId,
    origin: s.trip.from,
    confirmed: v.kind === 'confirmed',
    quoteId: v.kind === 'quote' ? s.quote.quoteId : null,
    split, passenger: p,
    fields: ticketFields(v.it, p),
    itinerary: describeItinerary(v.it),
  };
}

/** Labels for a completed booking, derived from the booking record (not from the current view). */
export function bookingLabels(s) {
  const b = s.booking;
  if (b?.status !== 'issued') return null;
  const w = worldOf(s);
  const it = itinerary(w, b.optionId, { totalCents: b.totalExtraCents, seatMap: b.seats, confirmed: true });
  const seatCount = Object.values(b.seats ?? {}).filter((m) => Object.values(m).some(Boolean)).length;
  const route = it.split ? it.label.replace(/^Split/, 'split') : it.vias.length ? `via ${it.vias.map(city).join(' and ')}` : 'nonstop';
  const over = b.overageEUR ?? Math.max(0, b.totalExtraCents / 100 - (b.limitEUR ?? 0));
  const under = (b.limitEUR ?? 0) - b.totalExtraCents / 100;
  return {
    title: `Rebooked ${route}`,
    seats: `${seatCount} seat${seatCount === 1 ? '' : 's'} booked`,
    budget: over > 0 ? `${money(over)} over budget · ${b.exceptionEUR === over ? 'approved' : 'not approved'}` : under > 0 ? `${money(under)} under budget` : 'On budget',
    over: over > 0,
  };
}

/** Short reason a route card can't be chosen, or how it compares with the budget. */
export function compareLabel(e) {
  if (!e) return '';
  if (e.violations.some((v) => v.startsWith('withdrawn'))) return 'Seats gone';
  if (e.seatsMin < e.seatsNeeded) return e.seatsMin === 0 ? 'Sold out' : `Only ${e.seatsMin} seat${e.seatsMin === 1 ? '' : 's'}`;
  if (e.violations.some((v) => v.startsWith('arrives'))) return 'Too late';
  if (e.violations.some((v) => v.includes('asked to avoid'))) return 'Avoided';
  if (e.violations.some((v) => v.includes('separates') || v.includes('splits your group'))) return 'Splits you up';
  if (e.violations.some((v) => v.includes('connections'))) return 'Too many stops';
  return null;
}

/** Up to three route cards: the active one plus the best alternatives, cheapest first. */
export function routeCards(s, { count = 3 } = {}) {
  const w = worldOf(s);
  const results = searchFlights(w, s.seats, s.constraints, s.withdrawn).filter((r) => !r.isFallback);
  const active = activeOptionId(s);
  const chosen = results.slice(0, count);
  // When a card is there only to show a route without enough seats, show the closest miss: the one
  // with the most seats (then the cheapest), so the comparison explains why a near fit was rejected.
  const short = (r) => r.seatsMin < r.seatsNeeded && !r.violations.some((v) => v.startsWith('withdrawn'));
  const nearest = results.filter(short).sort((a, b) => b.seatsMin - a.seatsMin || a.totalExtraCents - b.totalExtraCents);
  const slots = chosen.map((r, i) => (short(r) ? i : -1)).filter((i) => i >= 0);
  slots.forEach((i, n) => { chosen[i] = nearest[n]; });
  // Keep the active route and the route that just lost its seats in view, so the comparison stays stable.
  const keep = [active, s.withdrawn.at(-1)].filter(Boolean);
  for (const id of keep) {
    if (chosen.some((r) => r.optionId === id)) continue;
    const slot = chosen.findLastIndex((r) => !keep.includes(r.optionId));
    const found = results.find((r) => r.optionId === id);
    if (found && slot >= 0) chosen.splice(slot, 1, found);
  }
  const budget = s.constraints.maxExtraTotalEUR;
  return chosen.filter(Boolean).sort((a, b) => a.totalExtraCents - b.totalExtraCents || a.arrUtc - b.arrUtc).map((e) => {
    const it = itinerary(w, e.optionId);
    const blocked = compareLabel(e);
    const diff = e.totalExtraEUR - budget;
    return {
      optionId: e.optionId,
      title: it.title,
      cost: money(e.totalExtraEUR),
      arrives: `Arrives ${it.arrive.time}`,
      note: blocked ?? (diff === 0 ? 'On budget' : `${money(Math.abs(diff))} ${diff > 0 ? 'over' : 'under'}`),
      saving: !blocked && diff <= 0,
      selectable: !blocked,
      pick: s.proposal?.optionId === e.optionId,
      paths: it.paths,
      eval: e,
    };
  });
}

export function allRoutes(s) {
  const w = worldOf(s);
  return searchFlights(w, s.seats, s.constraints, s.withdrawn).filter((r) => !r.isFallback).map((e) => ({ e, it: itinerary(w, e.optionId), why: compareLabel(e) }));
}

/**
 * Standby's recommendation in one or two sentences: the best route that fits, and what it trades
 * off against the earliest alternative. Derived from the same search the cards use.
 */
export function recommendation(s) {
  const w = worldOf(s);
  const results = searchFlights(w, s.seats, s.constraints, s.withdrawn).filter((r) => !r.isFallback);
  const sellable = results.filter((r) => r.seatsMin >= r.seatsNeeded && !r.violations.some((v) => v.startsWith('withdrawn')));
  const fits = sellable.filter((r) => r.meets);
  const near = sellable.filter((r) => r.violations.length === 1 && r.overageEUR > 0).sort((a, b) => a.overageEUR - b.overageEUR);
  const pick = fits[0] ?? near[0];
  if (!pick) return { text: `Nothing fits these limits for ${people(w.pax)}. Your backup via Istanbul stays held.`, optionId: null };
  const name = (e) => itinerary(w, e.optionId).label.replace(/^Via /, 'via ').replace(/^Split/, 'split').replace(/^Nonstop/, 'nonstop');
  const allowed = (r) => !r.violations.some((v) => v.startsWith('arrives') || v.includes('avoid') || v.includes('separates') || v.includes('splits'));
  const fastest = sellable.filter(allowed).sort((a, b) => a.arrUtc - b.arrUtc)[0];
  const arrive = utcToLocal(w.destination, pick.arrUtc).hhmm;
  let text = `Go ${name(pick)}: arrives ${arrive}, ${money(pick.totalExtraEUR)} for ${people(w.pax)}`;
  text += pick.overageEUR > 0 ? `, ${money(pick.overageEUR)} over budget, so it needs your approval.` : ', within budget.';
  if (fastest && fastest.optionId !== pick.optionId && fastest.arrUtc < pick.arrUtc) {
    const mins = Math.round((pick.arrUtc - fastest.arrUtc) / 6e4);
    const extra = fastest.totalExtraEUR - pick.totalExtraEUR;
    const gap = mins >= 60 ? duration(mins) : `${mins} min`;
    text += ` Going ${name(fastest)} lands ${gap} earlier${extra > 0 ? ` for ${money(extra)} more` : ''}.`;
  }
  return { text, optionId: pick.optionId };
}
