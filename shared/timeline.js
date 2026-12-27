// Event-sourced history. Every visible state is reduce(events[0..i]). Replaying or scrubbing never
// calls the model or books anything: recorded agent steps and recorded switch results are re-applied.
import { worldFor, DEFAULT_TRIP, AIRPORTS, formatDateKey, sameTrip } from './scenario.js';
import {
  initialSeats, normaliseConstraints, constraintsKey, evaluate, fallbackBooking, describeOption, fmt,
} from './engine.js';

/** The simulated world a state belongs to. */
export const worldOf = (s) => worldFor(s.trip);
const people = (n) => `${n} traveller${n === 1 ? '' : 's'}`;
export const tripLabel = (t) => `${AIRPORTS[t.from].city} → ${AIRPORTS[t.to].city}, ${formatDateKey(t.date)}, ${people(t.party)}`;

export const PHASES = ['idle', 'offered', 'awaitingApproval', 'withdrawn', 'issued'];

export function initialState(trip = DEFAULT_TRIP, carry = {}) {
  const w = worldFor(trip);
  const constraints = normaliseConstraints(w, carry.constraints ?? {});
  return {
    trip: w.trip,
    tripVersion: carry.tripVersion ?? 0,
    constraints,
    constraintsVersion: carry.constraintsVersion ?? 0,
    seats: initialSeats(w),
    withdrawn: [],
    proposal: null,
    focus: null,
    pending: null,
    clarification: null,
    quote: null,
    approval: null,
    booking: fallbackBooking(w),
    committedApprovals: carry.committedApprovals ?? [],
    phase: 'idle',
    lastOutcome: null,
    trail: carry.trail ?? [],
    agentError: null,
    turn: null,
  };
}

/** Apply one event. Pure: returns a new state. */
export function apply(s, ev, i) {
  const n = { ...s, trail: s.trail };
  const push = (entry) => { n.trail = [...n.trail, { ...entry, index: i, t: ev.t }]; };
  switch (ev.type) {
    case 'init': {
      const w = worldOf(s);
      push({ kind: 'note', by: 'code', summary: disruption(w) });
      break;
    }
    case 'trip': {
      // A different journey is a separate simulation: nothing from the old one can be approved,
      // booked or answered by the agent here. Earlier steps, including an issued pass, stay in history.
      if (sameTrip(ev.trip, s.trip) && !ev.constraints && !ev.fresh) break;
      const was = s.phase === 'issued' ? ` The pass issued for ${tripLabel(s.trip)} stays in history.` : '';
      const next = initialState(ev.trip, { trail: n.trail, committedApprovals: s.committedApprovals, constraints: ev.constraints, tripVersion: s.tripVersion + 1, constraintsVersion: s.constraintsVersion + 1 });
      Object.assign(n, next);
      push({ kind: 'trip', by: ev.by ?? 'you', summary: `New trip: ${tripLabel(next.trip)}.${was}` });
      push({ kind: 'note', by: 'code', summary: disruption(worldOf(next)) });
      break;
    }
    case 'branch':
      push({ kind: 'note', by: 'you', summary: `New branch from step ${ev.atIndex + 1}. Earlier approvals no longer count here.` });
      n.quote = null; n.approval = null;
      break;
    case 'request':
      n.turn = { turnId: ev.turnId, mode: ev.mode, running: true };
      n.clarification = null; n.agentError = null;
      if (ev.text) push({ kind: 'request', by: 'you', summary: `“${ev.text}”`, mode: ev.mode });
      else if (ev.reason) push({ kind: 'request', by: 'code', summary: ev.reason, mode: ev.mode });
      break;
    case 'trail':
      push({ ...ev.entry, mode: ev.mode });
      break;
    case 'agentOutcome': {
      const o = ev.outcome;
      n.turn = { ...(s.turn ?? {}), running: false };
      n.lastOutcome = { status: o.status, mode: ev.mode };
      if (o.status === 'proposal') {
        n.proposal = { ...o.proposal, mode: ev.mode, turnId: ev.turnId };
        n.focus = o.proposal.optionId;
        n.pending = null;
        n.phase = 'offered';
      } else if (o.status === 'needs_confirmation') {
        n.pending = o.interpreted;
      } else if (o.status === 'clarification') {
        n.clarification = o.clarification;
      } else {
        n.agentError = { kind: o.errorKind ?? o.status, message: o.error, mode: ev.mode };
        push({ kind: 'error', by: 'code', summary: o.error || 'The agent stopped.' });
      }
      break;
    }
    case 'constraints': {
      const next = normaliseConstraints(worldOf(s), ev.constraints, s.constraints);
      if (constraintsKey(next) === constraintsKey(s.constraints)) break;
      n.constraints = next;
      n.constraintsVersion = s.constraintsVersion + 1;
      n.pending = null;
      const hadOffer = s.quote || s.proposal;
      n.quote = null; n.approval = null; n.proposal = null;
      if (s.phase !== 'issued') n.phase = s.focus ? 'offered' : 'idle';
      push({ kind: 'constraints', by: ev.by ?? 'you', summary: `Limits now: by ${next.arriveBy} ${formatDateKey(next.arriveByDate)}, €${next.maxExtraTotalEUR} total, ${next.together ? 'together' : 'may split'}${next.avoid.length ? `, avoiding ${next.avoid.map((a) => AIRPORTS[a].city).join(', ')}` : ''}.${hadOffer ? ' Earlier offer and approvals are void.' : ''}` });
      break;
    }
    case 'dismissPending':
      n.pending = null;
      push({ kind: 'note', by: 'you', summary: 'Kept the confirmed limits.' });
      break;
    case 'focus':
      if (s.phase === 'issued' || s.phase === 'awaitingApproval') break;
      n.focus = ev.optionId;
      n.phase = ev.optionId ? 'offered' : 'idle';
      break;
    case 'seats':
      n.seats = { ...s.seats, [ev.flightId]: ev.seats };
      push({ kind: 'inventory', by: 'code', summary: `${ev.label}: seats dropped to ${ev.seats}.` });
      break;
    case 'withdrawn':
      n.withdrawn = [...new Set([...s.withdrawn, ev.optionId])];
      if (s.proposal?.optionId === ev.optionId) n.proposal = null;
      n.quote = null; n.approval = null;
      n.phase = 'withdrawn';
      push({ kind: 'rejected', by: 'code', summary: `Offer withdrawn: ${ev.reason}. Fallback still held.` });
      break;
    case 'quote':
      n.quote = ev.quote;
      n.focus = ev.quote.optionId;
      n.phase = 'awaitingApproval';
      push({ kind: 'approval', by: 'code', summary: `Quote ${ev.quote.quoteId}: €${fmt(ev.quote.totalExtraEUR)} for ${s.trip.party === 1 ? 'you' : s.trip.party === 2 ? 'both' : `all ${s.trip.party}`}${ev.quote.overageEUR ? `, €${fmt(ev.quote.overageEUR)} over your limit` : ''}. Waiting for your approval.` });
      break;
    case 'decline':
      n.quote = null; n.approval = null;
      n.phase = 'withdrawn';
      push({ kind: 'approval', by: 'you', summary: 'Declined. Fallback still held.' });
      break;
    case 'approve':
      n.approval = ev.approval;
      push({ kind: 'approval', by: 'you', summary: `Approved €${fmt(ev.approval.totalExtraCents / 100)} total${ev.approval.exceptionEUR ? ` with a €${fmt(ev.approval.exceptionEUR)} exception` : ''}.` });
      break;
    case 'commit':
      n.seats = ev.seats;
      n.booking = ev.booking;
      n.committedApprovals = [...s.committedApprovals, ev.booking.approvalId];
      n.quote = null;
      n.phase = 'issued';
      push({ kind: 'approval', by: 'code', summary: `${s.trip.party === 1 ? 'You were' : s.trip.party === 2 ? 'Both travellers were' : `All ${s.trip.party} travellers were`} switched in one step, ${people(s.trip.party).replace('traveller', 'seat')} booked. Fallback released. Simulated, no real booking.` });
      break;
    case 'commitRejected':
      n.approval = null;
      if (ev.expired || ev.seatLoss) { n.quote = null; n.phase = 'withdrawn'; }
      push({ kind: 'rejected', by: 'code', summary: `Switch refused: ${ev.reason}` });
      break;
    case 'expireQuote':
      if (s.quote) { n.quote = { ...s.quote, expiresAt: ev.t - 1 }; push({ kind: 'note', by: 'test', summary: `Test control: quote ${s.quote.quoteId} marked expired.` }); }
      break;
    case 'note':
      push({ kind: 'note', by: ev.by ?? 'code', summary: ev.text });
      break;
    default:
      break;
  }
  return n;
}

function disruption(w) {
  const c = w.flightById[w.cancelledId], f = w.flightById[w.fallback[1]];
  return `${c.number} ${AIRPORTS[c.from].city}–${AIRPORTS[c.to].city} is cancelled. Fallback ${f.number} is held for ${w.pax === 1 ? 'you' : w.pax === 2 ? 'both of you' : `all ${w.pax} of you`}.`;
}

export function reduce(events, upto = events.length - 1) {
  let s = initialState(events[0]?.type === 'init' && events[0].trip ? events[0].trip : DEFAULT_TRIP);
  for (let i = 0; i <= upto && i < events.length; i++) s = apply(s, events[i], i);
  return s;
}

// ---- branches -------------------------------------------------------------

export function newHistory(now = Date.now(), trip = DEFAULT_TRIP) {
  const id = 'b1';
  return { version: 2, current: id, branches: { [id]: { id, label: 'Original', parentId: null, forkIndex: null, createdAt: now, events: [{ type: 'init', trip, t: now }] } } };
}

export function fork(history, branchId, atIndex, now = Date.now()) {
  const src = history.branches[branchId];
  const n = Object.keys(history.branches).length + 1;
  const id = `b${n}`;
  const events = src.events.slice(0, atIndex + 1).concat({ type: 'branch', t: now, from: branchId, atIndex });
  return {
    ...history,
    current: id,
    branches: { ...history.branches, [id]: { id, label: `Branch ${n}`, parentId: branchId, forkIndex: atIndex, createdAt: now, events } },
  };
}

/** A short outcome summary for comparing branches. */
export function summarise(branch) {
  const s = reduce(branch.events);
  const w = worldOf(s);
  const id = s.booking.status === 'issued' ? s.booking.optionId : s.quote?.optionId ?? s.proposal?.optionId ?? w.fallbackId;
  const d = describeOption(w, id, s.seats);
  const e = evaluate(w, id, s.seats, s.constraints, []);
  return {
    id: branch.id,
    label: branch.label,
    trip: tripLabel(s.trip),
    status: s.booking.status === 'issued' ? 'Issued' : s.quote ? 'Awaiting approval' : s.proposal ? 'Offered' : 'Fallback held',
    route: d.route,
    arrive: d.arrive,
    totalExtraEUR: s.booking.status === 'issued' ? s.booking.totalExtraCents / 100 : d.totalExtraEUR,
    meetsDeadline: !e.violations.some((v) => v.startsWith('arrives')),
    constraints: s.constraints,
    steps: branch.events.length,
  };
}

