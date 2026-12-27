// Code-owned rules: search, constraint checks, seats, quotes and the atomic switch.
// Nothing here trusts a model. Every function is pure and deterministic, and takes the trip's
// world (from worldFor) explicitly, so concurrent requests for different trips never mix.
import { AIRPORTS, HARD_LIMITS, utcToLocal, localToUtc, groupsOf, addDays } from './scenario.js';

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function initialSeats(w) {
  return Object.fromEntries(w.flights.map((x) => [x.id, x.seats]));
}

/** Clamp a constraint set to what this trip allows. The deadline date stays within two days of departure. */
export function normaliseConstraints(w, c = {}, base = w.defaults) {
  const out = { ...base };
  if (typeof c.arriveBy === 'string' && TIME_RE.test(c.arriveBy)) out.arriveBy = c.arriveBy;
  if (typeof c.arriveByDate === 'string' && DATE_RE.test(c.arriveByDate)) {
    const lo = w.trip.date, hi = addDays(w.trip.date, 2);
    if (c.arriveByDate >= lo && c.arriveByDate <= hi) out.arriveByDate = c.arriveByDate;
  }
  if (Number.isFinite(c.maxExtraTotalEUR)) out.maxExtraTotalEUR = Math.max(0, Math.min(5000, Math.round(c.maxExtraTotalEUR)));
  if (typeof c.together === 'boolean') out.together = c.together;
  if (Array.isArray(c.avoid)) out.avoid = [...new Set(c.avoid.map(resolveAirport).filter(Boolean))].filter((a) => w.hubs.includes(a)).sort();
  if (Number.isInteger(c.maxConnections)) out.maxConnections = Math.max(0, Math.min(1, c.maxConnections));
  return out;
}

export function resolveAirport(s) {
  if (typeof s !== 'string') return null;
  const t = s.trim().toLowerCase();
  if (!t) return null;
  for (const a of Object.values(AIRPORTS)) {
    if (a.code.toLowerCase() === t || a.city.toLowerCase() === t || a.aliases.includes(t)) return a.code;
  }
  return null;
}

const deadlineKey = (c) => `${c.arriveByDate} ${c.arriveBy}`;

/** Compare a proposed constraint set with the confirmed one. */
export function diffConstraints(confirmed, proposed) {
  const changes = [];
  const relaxations = [];
  if (deadlineKey(proposed) !== deadlineKey(confirmed)) {
    const c = { field: 'arriveBy', from: confirmed.arriveBy, to: proposed.arriveBy, fromDate: confirmed.arriveByDate, toDate: proposed.arriveByDate };
    changes.push(c);
    if (deadlineKey(proposed) > deadlineKey(confirmed)) relaxations.push(c);
  }
  if (proposed.maxExtraTotalEUR !== confirmed.maxExtraTotalEUR) {
    const c = { field: 'maxExtraTotalEUR', from: confirmed.maxExtraTotalEUR, to: proposed.maxExtraTotalEUR };
    changes.push(c);
    if (proposed.maxExtraTotalEUR > confirmed.maxExtraTotalEUR) relaxations.push(c);
  }
  if (proposed.together !== confirmed.together) {
    const c = { field: 'together', from: confirmed.together, to: proposed.together };
    changes.push(c);
    if (!proposed.together) relaxations.push(c);
  }
  const a = confirmed.avoid.join(','), b = proposed.avoid.join(',');
  if (a !== b) changes.push({ field: 'avoid', from: confirmed.avoid, to: proposed.avoid });
  if (proposed.maxConnections !== confirmed.maxConnections) changes.push({ field: 'maxConnections', from: confirmed.maxConnections, to: proposed.maxConnections });
  return { changes, relaxations: relaxations.filter((r) => HARD_LIMITS.includes(r.field)) };
}

export function constraintsKey(c) {
  return `${c.arriveByDate}|${c.arriveBy}|${c.maxExtraTotalEUR}|${c.together ? 1 : 0}|${c.avoid.join(',')}|${c.maxConnections}`;
}

/** The deadline as UTC, in the destination's local time zone. */
export function deadlineUtc(w, c) {
  return localToUtc(w.destination, c.arriveByDate, c.arriveBy);
}

// ---- itineraries -------------------------------------------------------

/** Per group: the flights, how many travellers, and the fewest seats on any of its legs. */
function seatGroups(w, o, seats) {
  return groupsOf(w, o).map(({ who, flightIds }) => ({
    who, flightIds, needed: who.length,
    available: Math.min(...flightIds.map((id) => seats[id] ?? 0)),
  }));
}

/** Facts about an option given current seats. Money is integer euro cents internally. */
export function describeOption(w, optionId, seats) {
  const o = w.optionById[optionId];
  if (!o) return null;
  const F = w.flightById;
  const groups = seatGroups(w, o, seats);
  let extraCents = 0;
  for (const g of groups) for (const id of g.flightIds) extraCents += F[id].extraPerPaxCents * g.needed;
  const arrUtc = Math.max(...o.legs.map((l) => F[l.at(-1)].arrUtc));
  const depUtc = Math.min(...o.legs.map((l) => F[l[0]].depUtc));
  const via = [...new Set(o.legs.flatMap((l) => l.slice(0, -1).map((id) => F[id].to)))];
  // The tightest group decides whether the option can be sold.
  const worst = groups.reduce((a, b) => (b.available - b.needed < a.available - a.needed ? b : a));
  const isFallback = optionId === w.fallbackId;
  const arrive = utcToLocal(w.destination, arrUtc);
  return {
    optionId,
    kind: o.kind,
    isFallback,
    route: o.legs.map((ids) => [F[ids[0]].from, ...ids.map((id) => F[id].to)].join('–')).join(' + '),
    flights: o.legs.map((ids) => ids.map((id) => F[id].number).join(' · ')),
    flightIds: o.legs.flat(),
    via,
    connections: Math.max(...o.legs.map((l) => l.length - 1)),
    depart: utcToLocal(w.origin, depUtc).label,
    arrive: arrive.hhmm,
    arriveDate: arrive.dateKey,
    arriveLabel: arrive.label,
    arrUtc,
    totalExtraCents: isFallback ? 0 : extraCents,
    totalExtraEUR: (isFallback ? 0 : extraCents) / 100,
    seatsMin: worst.available,
    seatsNeeded: worst.needed,
    travellers: w.pax,
  };
}

export function evaluate(w, optionId, seats, constraints, withdrawn = []) {
  const d = describeOption(w, optionId, seats);
  if (!d) return null;
  const late = d.arrUtc > deadlineUtc(w, constraints);
  if (d.isFallback) return { ...d, violations: late ? ['arrives after your deadline (this is your held reservation)'] : [], meets: !late, overageEUR: 0 };
  const v = [];
  if (withdrawn.includes(optionId)) v.push('withdrawn: seats were lost on recheck');
  if (d.seatsMin < d.seatsNeeded) v.push(d.seatsMin === 0 ? 'sold out' : `only ${d.seatsMin} seat${d.seatsMin === 1 ? '' : 's'} left`);
  if (late) v.push(`arrives ${d.arrive}, after ${constraints.arriveBy}`);
  if (d.connections > constraints.maxConnections) v.push('too many connections');
  const avoided = d.via.filter((a) => constraints.avoid.includes(a));
  if (avoided.length) v.push(`goes via ${avoided.map((a) => AIRPORTS[a].city).join(', ')}, which you asked to avoid`);
  if (d.kind === 'split' && constraints.together) v.push(w.pax === 2 ? 'separates the two of you' : 'splits your group');
  const overageEUR = Math.max(0, d.totalExtraEUR - constraints.maxExtraTotalEUR);
  if (overageEUR > 0) v.push(`€${fmt(d.totalExtraEUR)} is €${fmt(overageEUR)} over your €${constraints.maxExtraTotalEUR} limit`);
  return { ...d, violations: v, meets: v.length === 0, overageEUR };
}

export function fmt(n) {
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
}

/** searchFlights tool: every itinerary, evaluated against the given constraints. */
export function searchFlights(w, seats, constraints, withdrawn = []) {
  const all = w.options.map((o) => evaluate(w, o.id, seats, constraints, withdrawn));
  const rank = (e) => (e.meets ? 0 : e.violations.length === 1 && e.overageEUR > 0 ? 1 : 2);
  all.sort((a, b) => rank(a) - rank(b) || (a.meets && b.meets ? a.totalExtraCents - b.totalExtraCents || a.arrUtc - b.arrUtc : a.violations.length - b.violations.length || a.arrUtc - b.arrUtc));
  return all;
}

/** Best feasible option, or the nearest over-budget option as a candidate exception. */
export function recommend(results) {
  const ok = results.filter((r) => r.meets && !r.isFallback);
  if (ok.length) return { option: ok[0], exception: false };
  const near = results.filter((r) => !r.isFallback && r.violations.length === 1 && r.overageEUR > 0).sort((a, b) => a.overageEUR - b.overageEUR);
  if (near.length) return { option: near[0], exception: true };
  return { option: null, exception: false };
}

/** Seat check for every leg, for everyone travelling on it. */
export function checkSeats(w, optionId, seats) {
  const o = w.optionById[optionId];
  if (!o) return { ok: false, error: 'unknown_option' };
  const groups = seatGroups(w, o, seats);
  const perFlight = groups.flatMap((g) => g.flightIds.map((id) => ({ flight: w.flightById[id].number, available: seats[id] ?? 0, needed: g.needed })));
  const worst = groups.reduce((a, b) => (b.available - b.needed < a.available - a.needed ? b : a));
  return { optionId, perFlight, seatsMin: worst.available, needed: worst.needed, ok: perFlight.every((f) => f.available >= f.needed) };
}

// ---- quotes, approval, switch -----------------------------------------

let quoteCounter = 0;
export function makeQuote(w, optionId, seats, constraints, nowMs, ttlMs = w.quoteTtlMs, withdrawn = []) {
  const e = evaluate(w, optionId, seats, constraints, withdrawn);
  if (!e) return { ok: false, error: 'unknown_option' };
  if (e.isFallback) return { ok: false, error: 'fallback_needs_no_quote' };
  if (e.seatsMin < e.seatsNeeded) return { ok: false, error: 'not_enough_seats', seatsMin: e.seatsMin };
  quoteCounter += 1;
  return {
    ok: true,
    quote: {
      quoteId: `Q${nowMs.toString(36).slice(-5)}${quoteCounter}`.toUpperCase(),
      tripKey: w.key,
      optionId,
      totalExtraCents: e.totalExtraCents,
      totalExtraEUR: e.totalExtraEUR,
      overageEUR: e.overageEUR,
      limitEUR: constraints.maxExtraTotalEUR,
      constraintsKey: constraintsKey(constraints),
      issuedAt: nowMs,
      expiresAt: nowMs + ttlMs,
      blockingViolations: e.violations.filter((x) => !x.includes('over your')),
    },
  };
}

/**
 * The single atomic switch for the whole party. Returns {ok, seats, booking} or {ok:false, reason}.
 * On any failure the caller keeps the existing booking (the fallback) untouched.
 */
export function commitSwitch(w, { approval, quote, seats, constraints, booking, nowMs, committedApprovals = [] }) {
  if (!approval || !quote) return { ok: false, reason: 'No approval on record.' };
  if (committedApprovals.includes(approval.approvalId)) return { ok: false, reason: 'This approval was already used.', duplicate: true };
  if (booking.status === 'issued') return { ok: false, reason: 'A new itinerary is already issued.', duplicate: true };
  if (quote.tripKey !== w.key) return { ok: false, reason: 'The trip changed after this quote. Approve again.' };
  if (approval.quoteId !== quote.quoteId || approval.optionId !== quote.optionId) return { ok: false, reason: 'Approval does not match the quote.' };
  if (approval.totalExtraCents !== quote.totalExtraCents) return { ok: false, reason: 'Approved total differs from the quoted total.' };
  if (nowMs > quote.expiresAt) return { ok: false, reason: 'The quote expired before the switch. Your fallback is unchanged.', expired: true };
  if (quote.constraintsKey !== constraintsKey(constraints)) return { ok: false, reason: 'Your limits changed after this quote. Approve again.' };
  if (quote.blockingViolations.length) return { ok: false, reason: `Not allowed: ${quote.blockingViolations[0]}.` };
  if (quote.overageEUR > 0 && approval.exceptionEUR !== quote.overageEUR) return { ok: false, reason: `This needs an explicit €${fmt(quote.overageEUR)} exception.` };
  // Recheck every leg for everyone on it, against current inventory.
  const recheck = checkSeats(w, quote.optionId, seats);
  if (!recheck.ok) return { ok: false, reason: `Seats changed: ${recheck.seatsMin} left, ${recheck.needed} needed. Your fallback is unchanged.`, seatLoss: true };
  const priced = describeOption(w, quote.optionId, seats);
  if (priced.totalExtraCents !== quote.totalExtraCents) return { ok: false, reason: 'The fare changed after this quote. Approve again.' };
  // All checks passed: apply to the whole party in one step.
  const o = w.optionById[quote.optionId];
  const next = { ...seats };
  for (const g of groupsOf(w, o)) for (const id of g.flightIds) next[id] -= g.who.length;
  // Release the held fallback seats on the later Istanbul flight.
  for (const id of w.fallback) if (!w.original.includes(id)) next[id] += w.pax;
  return {
    ok: true,
    seats: next,
    booking: {
      status: 'issued', tripKey: w.key, optionId: quote.optionId, quoteId: quote.quoteId,
      totalExtraCents: quote.totalExtraCents, limitEUR: quote.limitEUR, overageEUR: quote.overageEUR,
      exceptionEUR: approval.exceptionEUR, approvalId: approval.approvalId, issuedAt: nowMs,
      travellers: w.pax, seats: assignSeats(w, quote.optionId, seats),
    },
  };
}

/** Seats still for sale on a flight: the first `count` codes of its seat plan. */
export function openSeats(w, flightId, seats) {
  const plan = w.flightById[flightId].seatPlan ?? [];
  return plan.slice(0, Math.max(0, seats[flightId] ?? 0));
}

/**
 * Deterministic seat assignment, run only inside the atomic switch. Returns
 * { [passengerId]: { [flightId]: seatCode } }. Flights the travellers already hold keep their
 * own seats. A group sits together, on the same seat codes on every leg when those are open on
 * all of them. A seat is never given to two travellers.
 */
export function assignSeats(w, optionId, seats) {
  const o = w.optionById[optionId];
  const out = Object.fromEntries(w.passengers.map((p) => [p.id, {}]));
  const taken = {};
  for (const { who, flightIds } of groupsOf(w, o)) {
    const own = flightIds.filter((id) => w.original.includes(id));
    for (const id of own) who.forEach((p) => { out[p.id][id] = p.seat; });
    const fresh = flightIds.filter((id) => !own.includes(id));
    if (!fresh.length) continue;
    const lists = fresh.map((id) => openSeats(w, id, seats).filter((c) => !(taken[id] ?? []).includes(c)));
    const common = lists[0].filter((code) => lists.every((l) => l.includes(code)));
    const pick = common.length >= who.length ? fresh.map(() => common.slice(0, who.length)) : lists.map((l) => l.slice(0, who.length));
    fresh.forEach((id, i) => who.forEach((p, k) => {
      const code = pick[i][k] ?? '';
      out[p.id][id] = code;
      if (code) (taken[id] ??= []).push(code);
    }));
  }
  return out;
}

/** Seats on the held fallback: their own seats on the first leg, the held block on the later flight. */
export function fallbackSeatMap(w) {
  const out = {};
  w.passengers.forEach((p, i) => {
    out[p.id] = {};
    for (const id of w.fallback) out[p.id][id] = w.original.includes(id) ? p.seat : w.fallbackSeats?.[id]?.[i] ?? '';
  });
  return out;
}

export function fallbackBooking(w) {
  return { status: 'fallback', tripKey: w.key, optionId: w.fallbackId, totalExtraCents: 0, travellers: w.pax, seats: fallbackSeatMap(w) };
}
