import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runAgent, LIMITS } from '../shared/harness.js';
import { parseModelOutput, flattenHistory } from '../shared/modelio.js';
import { initialSeats, normaliseConstraints } from '../shared/engine.js';
import worker, { validateInput } from '../worker/index.js';
import { worldFor } from '../shared/scenario.js';
const W = worldFor();

const seats = initialSeats(W);
const c = normaliseConstraints(W, {});
const scripted = (...turns) => { let i = 0; return async () => turns[i++] ?? { calls: [] }; };

test('rejects invented routes, unknown tools and invented prices', async () => {
  const out = await runAgent({ w: W,
    confirmed: c, seats,
    policy: scripted(
      { calls: [{ name: 'bookFlight', arguments: {} }] },
      { calls: [{ name: 'proposeItinerary', arguments: { optionId: 'opt-NJ999-NJ1000', message: 'Fly direct for €20' } }] },
      { calls: [{ name: 'searchFlights', arguments: {} }] },
      { calls: [{ name: 'proposeItinerary', arguments: { optionId: 'opt-SA801-SA11', message: 'Only €99 for both!' } }] },
    ),
  });
  assert.equal(out.status, 'proposal');
  assert.equal(out.proposal.optionId, 'opt-SA801-SA11');
  assert.doesNotMatch(out.proposal.message, /99/);
  const s = out.trail.map((t) => t.summary).join('\n');
  assert.match(s, /unknown tool/);
  assert.match(s, /does not exist/);
  assert.match(s, /price that does not match/);
});

test('requires the exact budget exception', async () => {
  const out = await runAgent({ w: W,
    confirmed: c, seats: { ...seats, SA11: 1 }, withdrawn: ['opt-SA801-SA11'],
    policy: scripted(
      { calls: [{ name: 'searchFlights', arguments: {} }] },
      { calls: [{ name: 'proposeItinerary', arguments: { optionId: 'opt-BO72-BO1311', message: 'Helsinki.' } }] },
      { calls: [{ name: 'proposeItinerary', arguments: { optionId: 'opt-BO72-BO1311', message: 'Helsinki, €35 over.', budgetExceptionEUR: 35 } }] },
    ),
  });
  assert.equal(out.status, 'proposal');
  assert.equal(out.proposal.overageEUR, 35);
  assert.match(out.trail.map((t) => t.summary).join('\n'), /without the exact exception/);
});

test('feeds the expired seat result back to the model', async () => {
  let seen;
  const out = await runAgent({ w: W,
    confirmed: c, seats: { ...seats, SA11: 1 }, withdrawn: ['opt-SA801-SA11'], event: { type: 'seatsLost', optionId: 'opt-SA801-SA11' },
    policy: async (messages) => { seen = seen ?? structuredClone(messages); return { calls: [{ name: 'askForClarification', arguments: { question: 'Keep fallback?' } }] }; },
  });
  const tool = seen.find((m) => m.role === 'tool');
  assert.equal(tool.name, 'checkSeats');
  assert.match(tool.content, /"quote":"expired"/);
  assert.equal(out.status, 'clarification');
});

test('holds relaxations for confirmation and does not search with them', async () => {
  const out = await runAgent({ w: W, confirmed: c, seats, policy: scripted({ calls: [{ name: 'searchFlights', arguments: { arriveBy: '12:00', avoid: 'Dubai' } }] }) });
  assert.equal(out.status, 'needs_confirmation');
  assert.deepEqual(out.interpreted.relaxations.map((r) => r.field), ['arriveBy']);
  assert.ok(!out.trail.some((t) => t.kind === 'result'));
});

test('caps turns, input size and plain-text replies', async () => {
  const loop = await runAgent({ w: W, confirmed: c, seats, policy: async () => ({ calls: [{ name: 'checkSeats', arguments: { optionId: 'nope' } }] }) });
  assert.equal(loop.status, 'turn_limit');
  assert.equal(loop.usage.turns, LIMITS.maxTurns);
  const long = await runAgent({ w: W, confirmed: c, seats, text: 'x'.repeat(LIMITS.maxRequestChars + 1), policy: scripted() });
  assert.equal(long.status, 'rejected_input');
  const chat = await runAgent({ w: W, confirmed: c, seats, policy: async () => ({ calls: [], text: 'Sure! Here is a poem…' }) });
  assert.equal(chat.status, 'no_tool');
  assert.ok(!JSON.stringify(chat).includes('poem'), 'free text never returned');
});

test('model errors are classified for the guided fallback', async () => {
  const q = await runAgent({ w: W, confirmed: c, seats, policy: async () => { throw new Error('4006: you have used up your daily free allocation of 10,000 neurons'); } });
  assert.equal(q.errorKind, 'quota');
  const t = await runAgent({ w: W, confirmed: c, seats, policy: async () => { throw Object.assign(new Error('x'), { name: 'AbortError' }); } });
  assert.equal(t.errorKind, 'timeout');
});

test('parses the Workers AI output shapes', () => {
  assert.equal(parseModelOutput({ tool_calls: [{ name: 'searchFlights', arguments: { arriveBy: '12:00' } }] }).calls[0].name, 'searchFlights');
  assert.equal(parseModelOutput({ tool_calls: [{ id: 'a', type: 'function', function: { name: 'checkSeats', arguments: '{"optionId":"x"}' } }] }).calls[0].arguments, '{"optionId":"x"}');
  assert.equal(parseModelOutput({ response: '<tool_call>{"name":"searchFlights","arguments":{}}</tool_call>' }).calls[0].name, 'searchFlights');
  assert.equal(parseModelOutput({ choices: [{ message: { tool_calls: [{ function: { name: 'askForClarification', arguments: '{}' } }] } }] }).calls.length, 1);
  assert.equal(parseModelOutput({ response: 'hello' }).calls.length, 0);
  const flat = flattenHistory([{ role: 'assistant', content: '', tool_calls: [{ function: { name: 'checkSeats', arguments: '{}' } }] }, { role: 'tool', name: 'checkSeats', content: '{}' }]);
  assert.equal(flat[1].role, 'user');
});

test('worker validates input: only known options, seats may only go down', () => {
  const v = validateInput({ text: 'hi', seats: { SA11: 99, BO72: 3, FAKE: 1 }, withdrawn: ['opt-x', 'opt-SA801-SA11'] });
  assert.equal(v.seats.SA11, 2);
  assert.equal(v.seats.BO72, 3);
  assert.equal(v.seats.FAKE, undefined);
  assert.deepEqual(v.withdrawn, ['opt-SA801-SA11']);
  assert.equal(validateInput({ text: '' }).error, 'empty_request');
});

function fakeEnv(run, extra = {}) {
  return { AI: { run }, ASSETS: { fetch: () => new Response('asset') }, ...extra };
}
async function call(env, body, headers = {}) {
  const pending = [];
  const res = await worker.fetch(new Request('http://localhost/api/agent', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'http://localhost', ...headers }, body: JSON.stringify(body) }), env, { waitUntil: (p) => pending.push(p) });
  const text = await res.text();
  await Promise.all(pending);
  return { res, lines: text.trim() ? text.trim().split('\n').map((l) => JSON.parse(l)) : [] };
}

test('worker runs a streamed live episode through the AI binding', async () => {
  const turns = [
    { tool_calls: [{ name: 'searchFlights', arguments: {} }] },
    { tool_calls: [{ name: 'checkSeats', arguments: { optionId: 'opt-SA801-SA11' } }] },
    { tool_calls: [{ name: 'proposeItinerary', arguments: { optionId: 'opt-SA801-SA11', message: 'Dubai keeps you together for €140.' } }] },
  ];
  let i = 0;
  const calls = [];
  const env = fakeEnv(async (model, input) => { calls.push({ model, input }); return turns[i++]; });
  const { res, lines } = await call(env, { text: 'Get us there by 10', turnId: 'abc' }, { 'CF-Connecting-IP': '1.1.1.1' });
  assert.equal(res.headers.get('Content-Type').split(';')[0], 'application/x-ndjson');
  assert.equal(calls[0].model, '@cf/ibm-granite/granite-4.0-h-micro');
  assert.equal(calls[0].input.tools.length, 4);
  assert.ok(calls[0].input.max_tokens <= 512);
  const outcome = lines.find((l) => l.type === 'outcome');
  assert.equal(outcome.outcome.status, 'proposal');
  assert.equal(outcome.turnId, 'abc');
  assert.ok(lines.filter((l) => l.type === 'trail').length >= 3);
});

test('worker reports quota exhaustion, missing binding, cross-origin and rate limits', async () => {
  const q = await call(fakeEnv(async () => { throw new Error('AiError: 4006: daily free allocation of neurons exceeded'); }), { text: 'hi' }, { 'CF-Connecting-IP': '2.2.2.2' });
  assert.equal(q.lines.at(-1).outcome.errorKind, 'quota');
  const none = await call({ ASSETS: {} }, { text: 'hi' }, { 'CF-Connecting-IP': '3.3.3.3' });
  assert.equal(none.res.status, 503);
  const xo = await call(fakeEnv(async () => ({})), { text: 'hi' }, { Origin: 'https://evil.example' });
  assert.equal(xo.res.status, 403);
  const limited = await call(fakeEnv(async () => ({}), { RATE_LIMITER: { limit: async () => ({ success: false }) } }), { text: 'hi' }, { 'CF-Connecting-IP': '4.4.4.4' });
  assert.equal(limited.res.status, 429);
});

test('worker retries with flattened history when a model rejects tool messages', async () => {
  const seenRoles = [];
  let n = 0;
  const env = fakeEnv(async (_m, input) => {
    seenRoles.push(input.messages.map((m) => m.role).join(','));
    n++;
    if (n === 1) return { tool_calls: [{ name: 'searchFlights', arguments: {} }] };
    if (input.messages.some((m) => m.role === 'tool')) throw new Error('400 Bad input: role tool not supported');
    return { tool_calls: [{ name: 'askForClarification', arguments: { question: 'OK?' } }] };
  });
  const { lines } = await call(env, { text: 'hi' }, { 'CF-Connecting-IP': '5.5.5.5' });
  assert.equal(lines.at(-1).outcome.status, 'clarification');
  assert.ok(!seenRoles.at(-1).includes('tool'));
});

test('never shows passengers internal codes in a question or a note', async () => {
  const out = await runAgent({ w: W,
    confirmed: c, seats,
    policy: scripted(
      { calls: [{ name: 'searchFlights', arguments: { arriveBy: '08:00' } }] },
      // The live model once asked this on the deployed site.
      { calls: [{ name: 'askForClarification', arguments: { question: 'Which optionId should I propose for rebooking? The only valid optionId from searchFlights is opt-NJ1985.', choices: 'opt-NJ1985' } }] },
      { calls: [{ name: 'askForClarification', arguments: { question: 'Should I propose it?', choices: 'Yes|opt-BO72-BO1311' } }] },
      { calls: [{ name: 'proposeItinerary', arguments: { optionId: 'opt-BO72-BO1311', message: 'opt-BO72-BO1311 lands first.', budgetExceptionEUR: 35 } }] },
    ),
  });
  assert.equal(out.status, 'proposal');
  assert.equal(out.proposal.optionId, 'opt-BO72-BO1311');
  assert.doesNotMatch(out.proposal.message, /opt-|optionId/i);
  const s = out.trail.map((t) => t.summary).join('\n');
  assert.equal(s.match(/question that used internal codes/g).length, 2);
  assert.match(s, /note used internal codes/);
});

test('a plain-language question still reaches the passengers', async () => {
  const out = await runAgent({ w: W, confirmed: c, seats, text: 'hello',
    policy: scripted({ calls: [{ name: 'askForClarification', arguments: { question: 'Do you want to land earlier, or stay within budget?', choices: 'Land earlier|Stay within budget' } }] }) });
  assert.equal(out.status, 'clarification');
  assert.equal(out.clarification.choices.length, 2);
});

test('repairs near-JSON tool arguments a small model writes', async () => {
  const { parseArgs } = await import('../shared/harness.js');
  assert.deepEqual(parseArgs('{arriveBy: 08:00, together: True}'), { arriveBy: '08:00', together: true });
  assert.deepEqual(parseArgs("{'arriveBy': '08:00',}"), { arriveBy: '08:00' });
  assert.deepEqual(parseArgs(JSON.stringify(JSON.stringify({ together: true }))), { together: true });
  assert.equal(parseArgs('[1]'), null);
  assert.equal(parseArgs('search please'), null);
  const out = await runAgent({ w: W, confirmed: c, seats,
    policy: scripted(
      { calls: [{ name: 'searchFlights', arguments: '{arriveBy: 08:00, together: true}' }] },
      { calls: [{ name: 'proposeItinerary', arguments: { optionId: 'opt-BO72-BO1311', message: 'The only way to land before 08:00.', budgetExceptionEUR: 35 } }] },
    ) });
  assert.equal(out.status, 'proposal');
  assert.equal(out.effective.arriveBy, '08:00');
});

test('replaces a note that names flights or places not on the route', async () => {
  const { wrongPlaces } = await import('../shared/harness.js');
  const id = 'opt-SA801-SA11';
  assert.equal(wrongPlaces(W, id, 'HND→DXB→LHR (SA 801) then DXB→LHR (SA 11).'), false);
  assert.equal(wrongPlaces(W, id, 'LHR→DXB on SA 11.'), true);
  assert.equal(wrongPlaces(W, id, 'Fly BO 72 via Helsinki.'), true);
  assert.equal(wrongPlaces(W, id, 'Going via Helsinki is faster.'), true);
  assert.equal(wrongPlaces(W, id, 'HND → DXB → LHR on SA 801 and SA 11 keeps you together.'), false);
  assert.equal(wrongPlaces(W, id, 'Via Dubai keeps you together and within budget.'), false);
  const out = await runAgent({ w: W, confirmed: c, seats,
    policy: scripted(
      { calls: [{ name: 'searchFlights', arguments: {} }] },
      { calls: [{ name: 'proposeItinerary', arguments: { optionId: id, message: 'Change in Helsinki on SA 801.' } }] },
    ) });
  assert.equal(out.status, 'proposal');
  assert.doesNotMatch(out.proposal.message, /Helsinki/);
  assert.match(out.trail.map((t) => t.summary).join('\n'), /not on this route/);
});

test('the model sees short ids and a suggested option, and code maps them back', async () => {
  let search;
  const out = await runAgent({ w: W, confirmed: c, seats, text: 'We can land by 08:00 at the latest. Keep us together.',
    policy: async (messages) => {
      const tools = messages.filter((m) => m.role === 'tool');
      if (!tools.length) return { calls: [{ name: 'searchFlights', arguments: '{"arriveBy":"08:00","together":true}' }] };
      search ??= JSON.parse(tools[0].content);
      const s = search.suggested;
      // Seen live: the model miscopied long ids. A wrong id now gets the valid list back.
      if (tools.length === 1) return { calls: [{ name: 'checkSeats', arguments: { optionId: 'opt-BO72-BO131' } }] };
      if (tools.length === 2) {
        assert.match(JSON.parse(tools[1].content).hint, /R1, R2/);
        return { calls: [{ name: 'checkSeats', arguments: { optionId: s.optionId } }] };
      }
      return { calls: [{ name: 'proposeItinerary', arguments: { optionId: s.optionId, message: 'The only way to land before 08:00.', budgetExceptionEUR: s.budgetExceptionEUR } }] };
    } });
  assert.ok(search.options.every((o) => /^R\d+$/.test(o.optionId)));
  assert.equal(search.suggested.budgetExceptionEUR, 35);
  assert.equal(out.status, 'proposal');
  assert.equal(out.proposal.optionId, 'opt-BO72-BO1311');
  assert.equal(out.proposal.overageEUR, 35);
});

test('the guided planner keeps real ids', async () => {
  let content;
  await runAgent({ w: W, confirmed: c, seats, source: 'guided',
    policy: async (m) => { const t = m.find((x) => x.role === 'tool'); if (t) { content = JSON.parse(t.content); return { calls: [] }; } return { calls: [{ name: 'searchFlights', arguments: {} }] }; } });
  assert.ok(content.options.every((o) => /^(opt|split)-/.test(o.optionId)));
  assert.equal(content.suggested.optionId, 'opt-SA801-SA11');
});
