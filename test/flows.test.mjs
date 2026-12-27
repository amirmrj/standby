import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runAgent } from '../shared/harness.js';
import { createGuidedPolicy, parseRequest } from '../shared/guided.js';
import { newHistory, reduce, summarise } from '../shared/timeline.js';
import * as A from '../shared/actions.js';
import { worldFor } from '../shared/scenario.js';
const W = worldFor();

const T0 = Date.UTC(2026, 11, 20, 12);

async function guidedTurn(h, text, now, event) {
  const turnId = 't' + now;
  h = A.startTurn(h, { turnId, mode: 'guided', text }, now);
  const ctx = A.agentContext(h);
  const w = worldFor(ctx.trip);
  const out = await runAgent({ w, policy: createGuidedPolicy(text, w), text, confirmed: ctx.confirmed, seats: ctx.fullSeats, withdrawn: ctx.withdrawn, event, source: 'rules' });
  for (const e of out.trail) h = A.recordTrail(h, turnId, 'guided', e, now).h;
  return A.recordOutcome(h, turnId, 'guided', { ...out, trail: undefined }, now).h;
}

test('guided scenario: Dubai loses a seat, replan offers €235 with explicit €35 exception, approval issues', async () => {
  let h = newHistory(T0);
  h = await guidedTurn(h, '', T0 + 1);
  let s = A.headState(h);
  assert.equal(s.proposal.optionId, 'opt-SA801-SA11');
  assert.equal(s.phase, 'offered');

  const sel = A.select(h, 'opt-SA801-SA11', T0 + 2);
  assert.ok(sel.seatsLost);
  h = sel.h;
  s = A.headState(h);
  assert.equal(s.phase, 'withdrawn');
  assert.equal(s.seats.SA11, 1);
  assert.equal(s.booking.status, 'fallback', 'fallback preserved');

  h = await guidedTurn(h, '', T0 + 3, { type: 'seatsLost', optionId: 'opt-SA801-SA11' });
  s = A.headState(h);
  assert.equal(s.phase, 'awaitingApproval');
  assert.equal(s.quote.optionId, 'opt-BO72-BO1311');
  assert.equal(s.quote.totalExtraEUR, 235);
  assert.equal(s.quote.overageEUR, 35);

  const noException = A.approve(h, {}, T0 + 4);
  assert.equal(noException.ignored, 'exception_required');

  const ok = A.approve(h, { exceptionAccepted: true }, T0 + 5);
  assert.equal(ok.ok, true);
  h = ok.h;
  s = A.headState(h);
  assert.equal(s.phase, 'issued');
  assert.equal(s.booking.optionId, 'opt-BO72-BO1311');
  assert.equal(s.seats.BO72, 7);
  assert.equal(s.seats.NJ1985, 4, 'fallback seats released');

  const again = A.approve(h, { exceptionAccepted: true }, T0 + 6);
  assert.ok(again.ignored, 'double click does nothing');
  assert.equal(A.branchOf(again.h).events.length, A.branchOf(h).events.length);
});

test('decline returns to alternatives and keeps the fallback', async () => {
  let h = newHistory(T0);
  h = A.select(h, 'opt-BO72-BO1311', T0 + 1).h;
  assert.equal(A.headState(h).phase, 'awaitingApproval');
  h = A.decline(h, T0 + 2).h;
  const s = A.headState(h);
  assert.equal(s.phase, 'withdrawn');
  assert.equal(s.quote, null);
  assert.equal(s.booking.status, 'fallback');
});

test('an expired quote never replaces the fallback', () => {
  let h = newHistory(T0);
  h = A.select(h, 'opt-BO72-BO1311', T0).h;
  const late = A.approve(h, { exceptionAccepted: true }, T0 + 6 * 60e3);
  assert.equal(late.ok, false);
  const s = A.headState(late.h);
  assert.equal(s.booking.status, 'fallback');
  assert.match(s.trail.at(-1).summary, /expired/);
});

test('stale agent responses are discarded', async () => {
  let h = newHistory(T0);
  h = A.startTurn(h, { turnId: 'old', mode: 'live', text: 'a' }, T0);
  h = A.startTurn(h, { turnId: 'new', mode: 'live', text: 'b' }, T0 + 1);
  const r = A.recordOutcome(h, 'old', 'live', { status: 'proposal', proposal: { optionId: 'opt-SA801-SA11', message: 'x', overageEUR: 0 } }, T0 + 2);
  assert.ok(r.stale);
  assert.equal(A.headState(r.h).proposal, null);
});

test('relaxing a hard limit waits for confirmation; changes preserve unchanged limits', async () => {
  const text = 'We can arrive by noon now, but keep us together and avoid Dubai.';
  let h = newHistory(T0);
  h = await guidedTurn(h, text, T0 + 1);
  let s = A.headState(h);
  assert.ok(s.pending);
  assert.equal(s.constraints.arriveBy, '10:00');
  h = A.confirmPending(h, T0 + 2).h;
  s = A.headState(h);
  assert.equal(s.constraints.arriveBy, '12:00');
  assert.deepEqual(s.constraints.avoid, ['DXB']);
  assert.equal(s.constraints.maxExtraTotalEUR, 200);
  h = await guidedTurn(h, text, T0 + 3);
  assert.equal(A.headState(h).proposal.optionId, 'opt-NJ52-NJ1983');
});

test('keep limits applies only non-relaxing changes', async () => {
  let h = newHistory(T0);
  h = await guidedTurn(h, 'Arrive by noon and avoid Dubai', T0 + 1);
  h = A.keepPending(h, T0 + 2).h;
  const s = A.headState(h);
  assert.equal(s.constraints.arriveBy, '10:00');
  assert.deepEqual(s.constraints.avoid, ['DXB']);
});

test('branching at a checkpoint keeps the original history and voids approvals', async () => {
  let h = newHistory(T0);
  h = A.select(h, 'opt-BO72-BO1311', T0 + 1).h;
  const original = A.branchOf(h).events.length;
  const idx = original - 1; // at the quote
  const r = A.atCheckpoint(h, idx - 1, T0 + 2);
  assert.ok(r.forked);
  h = A.setConstraints(r.h, { maxExtraTotalEUR: 250 }, 'you', T0 + 3).h;
  assert.equal(h.branches.b1.events.length, original, 'original untouched');
  const s = A.headState(h);
  assert.equal(s.quote, null);
  assert.equal(s.constraints.maxExtraTotalEUR, 250);
  const cmp = Object.values(h.branches).map(summarise);
  assert.equal(cmp.length, 2);
});

test('replay re-applies recorded events deterministically, with no new events', async () => {
  let h = newHistory(T0);
  h = await guidedTurn(h, '', T0 + 1);
  h = A.select(h, 'opt-SA801-SA11', T0 + 2).h;
  const ev = A.branchOf(h).events;
  const a = JSON.stringify(reduce(ev));
  for (let i = 0; i < ev.length; i++) reduce(ev, i);
  assert.equal(JSON.stringify(reduce(ev)), a);
  assert.equal(A.branchOf(h).events.length, ev.length);
});

test('changing the budget changes the result', async () => {
  let h = newHistory(T0);
  h = A.setConstraints(h, { maxExtraTotalEUR: 250 }, 'you', T0).h;
  h = A.select(h, 'opt-SA801-SA11', T0 + 1).h; // seat loss
  h = await guidedTurn(h, '', T0 + 2, { type: 'seatsLost', optionId: 'opt-SA801-SA11' });
  const s = A.headState(h);
  assert.equal(s.proposal.optionId, 'opt-BO72-BO1311');
  assert.equal(s.proposal.overageEUR, 0, 'within the raised budget');
  assert.equal(s.phase, 'offered');
});

test('the rule reader handles new phrasing', () => {
  assert.deepEqual(parseRequest('Land before 11am, budget 300 euros', W).args, { arriveBy: '11:00', maxExtraTotalEUR: 300 });
  assert.equal(parseRequest('we could split up if it helps', W).args.together, false);
  assert.ok(parseRequest('later is fine', W).question);
  assert.ok(parseRequest('tell me a joke', W).question);
  assert.equal(parseRequest('not through doha or dubai', W).args.avoid, 'DOH,DXB');
});
