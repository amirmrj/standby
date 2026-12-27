// User and system actions as pure history transitions. The UI calls these; tests drive them directly.
import { normaliseTrip, worldFor, sameTrip } from './scenario.js';
import { checkSeats, makeQuote, commitSwitch, normaliseConstraints, constraintsKey } from './engine.js';
import { reduce, fork, worldOf } from './timeline.js';

export const branchOf = (h) => h.branches[h.current];
export const headState = (h) => reduce(branchOf(h).events);

export function append(h, ...events) {
  const b = branchOf(h);
  return { ...h, branches: { ...h.branches, [b.id]: { ...b, events: [...b.events, ...events] } } };
}

/** If the visitor is looking at an earlier checkpoint, a change creates a branch there first. */
export function atCheckpoint(h, viewIndex, now) {
  const b = branchOf(h);
  if (viewIndex == null || viewIndex >= b.events.length - 1) return { h, forked: false };
  const s = reduce(b.events, viewIndex);
  if (s.phase === 'issued') return { h, forked: false, blocked: 'Scrub to a step before the ticket was issued to branch from it.' };
  return { h: fork(h, b.id, viewIndex, now), forked: true };
}

export function focus(h, optionId, now) {
  const s = headState(h);
  if (s.phase === 'issued' || s.phase === 'awaitingApproval' || (s.focus === optionId && s.phase === (optionId ? 'offered' : 'idle'))) return h;
  return append(h, { type: 'focus', optionId, t: now });
}

/** Select an option to approve: code rechecks inventory, then quotes or withdraws. */
export function select(h, optionId, now) {
  let s = headState(h);
  const w = worldOf(s);
  if (!w.optionById[optionId] || optionId === w.fallbackId) return { h, ignored: 'unknown' };
  if (s.phase === 'issued' || (s.phase === 'awaitingApproval' && s.quote)) return { h, ignored: 'busy' };
  const events = [];
  if (s.focus !== optionId) events.push({ type: 'focus', optionId, t: now });
  // Scripted inventory pressure in this simulated world.
  for (const ev of w.inventoryEvents) {
    if (ev.onSelect && w.optionById[optionId].legs.flat().includes(ev.flightId) && s.seats[ev.flightId] > ev.seatsAfter) {
      events.push({ type: 'seats', flightId: ev.flightId, seats: ev.seatsAfter, label: w.flightById[ev.flightId].number, t: now });
      s = { ...s, seats: { ...s.seats, [ev.flightId]: ev.seatsAfter } };
    }
  }
  const seat = checkSeats(w, optionId, s.seats);
  events.push({ type: 'trail', mode: 'code', entry: { kind: 'tool', by: 'code', tool: 'checkSeats', args: { optionId }, summary: `Recheck on select: ${seat.seatsMin} available, ${seat.needed} needed.`, ok: seat.ok }, t: now });
  if (!seat.ok) {
    events.push({ type: 'withdrawn', optionId, reason: `only ${seat.seatsMin} seat${seat.seatsMin === 1 ? '' : 's'} left, ${seat.needed} needed`, t: now });
    return { h: append(h, ...events), seatsLost: true };
  }
  const q = makeQuote(w, optionId, s.seats, s.constraints, now, w.quoteTtlMs, s.withdrawn);
  if (!q.ok) return { h: append(h, ...events), ignored: q.error };
  if (q.quote.blockingViolations.length) {
    events.push({ type: 'note', text: `Can’t approve this one: ${q.quote.blockingViolations[0]}. Change a limit first.`, t: now });
    return { h: append(h, ...events), blocked: q.quote.blockingViolations[0] };
  }
  events.push({ type: 'quote', quote: q.quote, t: now });
  return { h: append(h, ...events) };
}

export function decline(h, now) {
  const s = headState(h);
  if (s.phase !== 'awaitingApproval') return { h, ignored: true };
  return { h: append(h, { type: 'decline', quoteId: s.quote?.quoteId, t: now }) };
}

/** The visitor approves the exact quote shown. Revalidates, then switches both passengers at once. */
export function approve(h, { exceptionAccepted = false, quoteId } = {}, now) {
  const s = headState(h);
  if (s.phase !== 'awaitingApproval' || !s.quote) return { h, ignored: 'not_awaiting' };
  if (quoteId && quoteId !== s.quote.quoteId) return { h, ignored: 'stale_quote' };
  const q = s.quote;
  if (q.overageEUR > 0 && !exceptionAccepted) return { h, ignored: 'exception_required' };
  const approval = { approvalId: `${q.quoteId}-A`, quoteId: q.quoteId, optionId: q.optionId, totalExtraCents: q.totalExtraCents, exceptionEUR: exceptionAccepted ? q.overageEUR : 0 };
  if (s.committedApprovals.includes(approval.approvalId)) return { h, ignored: 'duplicate' };
  const res = commitSwitch(worldOf(s), { approval, quote: q, seats: s.seats, constraints: s.constraints, booking: s.booking, nowMs: now, committedApprovals: s.committedApprovals });
  const events = [{ type: 'approve', approval, t: now }];
  if (res.ok) events.push({ type: 'commit', seats: res.seats, booking: res.booking, t: now });
  else events.push({ type: 'commitRejected', reason: res.reason, expired: !!res.expired, seatLoss: !!res.seatLoss, t: now });
  return { h: append(h, ...events), ok: res.ok, reason: res.reason };
}

export function setConstraints(h, constraints, by, now) {
  const s = headState(h);
  if (s.phase === 'issued') return { h, ignored: 'issued' };
  return { h: append(h, { type: 'constraints', constraints: normaliseConstraints(worldOf(s), constraints, s.constraints), by, t: now }) };
}

/**
 * Change the journey itself. A different journey starts a separate simulation (allowed after a
 * pass is issued: that pass stays in history). Same journey: only the limits change.
 */
export function setTrip(h, input, constraints, now, { fresh = false } = {}) {
  const { trip, error } = normaliseTrip(input);
  if (error) return { h, error };
  const s = headState(h);
  if (sameTrip(trip, s.trip) && !fresh) {
    if (!constraints) return { h, ignored: 'same' };
    const next = normaliseConstraints(worldOf(s), constraints, s.constraints);
    if (constraintsKey(next) === constraintsKey(s.constraints)) return { h, ignored: 'same' };
    if (s.phase === 'issued') return { h, error: 'This trip is already issued. Change the journey to start a new simulation.' };
    return setConstraints(h, next, 'you', now);
  }
  const w = worldFor(trip);
  const c = constraints ? normaliseConstraints(w, constraints) : undefined;
  return { h: append(h, { type: 'trip', trip, constraints: c, fresh: fresh || undefined, by: 'you', t: now }), newTrip: true };
}

export function confirmPending(h, now) {
  const s = headState(h);
  if (!s.pending) return { h, ignored: true };
  return setConstraints(h, s.pending.proposed, 'you, confirming the agent’s reading', now);
}

/** Keep the hard limits; still apply changes that do not relax anything. */
export function keepPending(h, now) {
  const s = headState(h);
  if (!s.pending) return { h, ignored: true };
  const c = { ...s.pending.proposed };
  for (const r of s.pending.relaxations) c[r.field] = r.from;
  let next = append(h, { type: 'dismissPending', t: now });
  return setConstraints(next, c, 'you', now);
}

// ---- agent turns -----------------------------------------------------------

export function startTurn(h, { turnId, mode, text, reason }, now) {
  return append(h, { type: 'request', turnId, mode, text, reason, t: now });
}

/** A response belongs to the current turn of the current branch, or it is stale. */
export function isCurrentTurn(h, turnId) {
  const s = headState(h);
  return Boolean(s.turn && s.turn.running && s.turn.turnId === turnId);
}

export function recordTrail(h, turnId, mode, entry, now) {
  if (!isCurrentTurn(h, turnId)) return { h, stale: true };
  return { h: append(h, { type: 'trail', turnId, mode, entry, t: now }) };
}

export function recordOutcome(h, turnId, mode, outcome, now) {
  if (!isCurrentTurn(h, turnId)) return { h, stale: true };
  let next = append(h, { type: 'agentOutcome', turnId, mode, outcome, t: now });
  // An over-budget proposal goes straight to approval: code rechecks seats and quotes it.
  if (outcome.status === 'proposal' && outcome.proposal.overageEUR > 0) next = select(next, outcome.proposal.optionId, now).h;
  return { h: next };
}

/** Record a discarded stale response without letting it change anything. */
export function noteStale(h, now) {
  return append(h, { type: 'note', by: 'code', text: 'Discarded a stale agent response. Nothing changed.', t: now });
}

export function agentContext(h) {
  const s = headState(h);
  const w = worldOf(s);
  const seats = {};
  for (const [id, n] of Object.entries(s.seats)) if (n !== w.flightById[id].seats) seats[id] = n;
  return { trip: s.trip, confirmed: s.constraints, seats, fullSeats: s.seats, withdrawn: s.withdrawn };
}
