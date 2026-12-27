// Standby preview Worker: serves the static build and one same-origin endpoint, POST /api/agent.
// Workers AI binding only. No third-party keys, no database, no paid fallback.
import { runAgent, LIMITS } from '../shared/harness.js';
import { parseModelOutput, flattenHistory } from '../shared/modelio.js';
import { initialSeats, normaliseConstraints } from '../shared/engine.js';
import { normaliseTrip, worldFor, DEFAULT_TRIP } from '../shared/scenario.js';

const DEFAULT_MODEL = '@cf/ibm-granite/granite-4.0-h-micro';
const MAX_BODY = 8_000;

// Per-isolate backstops. The Workers Rate Limiting binding (RATE_LIMITER) is the primary limit.
const recent = new Map();
let day = '';
let dayCount = 0;

/**
 * The Standby API, mountable under any prefix. `base` is the path the app is served from
 * ('/' here; '/work/standby/demo/' on the portfolio). Returns null for paths outside base + 'api/'.
 */
export function standbyApi(request, env, ctx, base = '/') {
  const url = new URL(request.url);
  const api = base + 'api/';
  if (!url.pathname.startsWith(api)) return null;
  const route = url.pathname.slice(api.length);
  if (route === 'health') {
    return json({ live: Boolean(env.AI), model: env.STANDBY_MODEL || DEFAULT_MODEL, limits: LIMITS });
  }
  if (route === 'agent') return handleAgent(request, env, ctx, url);
  return json({ error: 'not_found' }, 404);
}

export default {
  async fetch(request, env, ctx) {
    return (await standbyApi(request, env, ctx)) ?? env.ASSETS.fetch(request);
  },
};

async function handleAgent(request, env, ctx, url) {
  if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
  const origin = request.headers.get('Origin');
  if (origin && origin !== url.origin) return json({ error: 'cross_origin' }, 403);
  if (!(request.headers.get('Content-Type') || '').includes('application/json')) return json({ error: 'json_only' }, 415);

  const ip = request.headers.get('CF-Connecting-IP') || 'local';
  if (env.RATE_LIMITER) {
    const { success } = await env.RATE_LIMITER.limit({ key: ip });
    if (!success) return json({ error: 'rate_limited', errorKind: 'rate_limited', message: 'Too many live requests. Try again in a minute, or use the guided demo.' }, 429);
  }
  const now = Date.now();
  const hits = (recent.get(ip) || []).filter((t) => now - t < 10 * 60e3);
  if (hits.length >= Number(env.STANDBY_PER_VISITOR_10MIN || 12)) return json({ error: 'rate_limited', errorKind: 'rate_limited', message: 'Too many live requests. Try again in a few minutes, or use the guided demo.' }, 429);
  hits.push(now); recent.set(ip, hits);
  const today = new Date(now).toISOString().slice(0, 10);
  if (today !== day) { day = today; dayCount = 0; }
  if (++dayCount > Number(env.STANDBY_DAILY_CAP || 250)) return json({ error: 'daily_cap', errorKind: 'quota', message: 'Today’s live demo allowance is used up. The guided demo still works.' }, 429);

  const raw = await request.text();
  if (raw.length > MAX_BODY) return json({ error: 'too_large' }, 413);
  let body;
  try { body = JSON.parse(raw); } catch { return json({ error: 'bad_json' }, 400); }
  const input = validateInput(body);
  if (input.error) return json({ error: input.error }, 400);

  if (!env.AI) {
    return json({ turnId: input.turnId, outcome: { status: 'model_error', errorKind: 'unavailable', error: 'Live AI is not configured on this server.', trail: [] } }, 503);
  }

  const model = env.STANDBY_MODEL || DEFAULT_MODEL;
  const maxTokens = Math.min(Number(env.STANDBY_MAX_TOKENS || LIMITS.maxOutputTokens), 512);
  const started = Date.now();
  let flatten = false;
  const policy = async (messages, tools) => {
    const remaining = LIMITS.maxRuntimeMs - (Date.now() - started);
    if (remaining < 1500) throw Object.assign(new Error('timeout'), { name: 'AbortError' });
    const run = (msgs) => withTimeout(env.AI.run(model, { messages: msgs, tools, max_tokens: maxTokens, temperature: 0.1 }), remaining);
    let res;
    try {
      res = await run(flatten ? flattenHistory(messages) : messages);
    } catch (err) {
      const m = String(err?.message || err).toLowerCase();
      const retryable = !flatten && messages.some((x) => x.role === 'tool') && !/neuron|quota|allocation|4006|timeout|429|rate/.test(m);
      if (!retryable) throw err;
      flatten = true; // this model rejected structured tool history; continue with the same history as plain turns
      res = await run(flattenHistory(messages));
    }
    return parseModelOutput(res);
  };

  // Stream each trail step as NDJSON so visitors watch tools run, then the final outcome.
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const enc = new TextEncoder();
  const send = (obj) => writer.write(enc.encode(JSON.stringify(obj) + '\n')).catch(() => {});
  ctx.waitUntil((async () => {
    send({ type: 'start', turnId: input.turnId, model, mode: 'live' });
    let outcome;
    try {
      outcome = await runAgent({
        w: input.w, policy, source: 'model', text: input.text, confirmed: input.confirmed, seats: input.seats, withdrawn: input.withdrawn,
        event: input.event, deadlineMs: LIMITS.maxRuntimeMs, onTrail: (entry) => send({ type: 'trail', turnId: input.turnId, entry }),
      });
    } catch (err) {
      outcome = { status: 'model_error', errorKind: 'upstream', error: 'The agent failed unexpectedly.', trail: [] };
    }
    send({ type: 'outcome', turnId: input.turnId, model, outcome: { ...outcome, trail: undefined } });
    await writer.close().catch(() => {});
  })());
  return new Response(readable, { headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
}

/**
 * Accept only the shape this travel task needs. The trip must be one of the supported journeys;
 * the server rebuilds its inventory itself. Seat counts may only go down from that inventory.
 */
export function validateInput(b) {
  if (!b || typeof b !== 'object') return { error: 'bad_body' };
  const text = typeof b.text === 'string' ? b.text.trim() : '';
  if (text.length > LIMITS.maxRequestChars) return { error: 'text_too_long' };
  const turnId = typeof b.turnId === 'string' ? b.turnId.slice(0, 40) : '';
  const { trip, error } = normaliseTrip(b.trip ?? DEFAULT_TRIP);
  if (error) return { error: 'bad_trip' };
  const w = worldFor(trip);
  const BASE_SEATS = initialSeats(w);
  const confirmed = normaliseConstraints(w, b.confirmed || {});
  const seats = { ...BASE_SEATS };
  if (b.seats && typeof b.seats === 'object') {
    for (const [id, n] of Object.entries(b.seats)) {
      if (id in BASE_SEATS && Number.isInteger(n) && n >= 0 && n <= BASE_SEATS[id]) seats[id] = n;
    }
  }
  const withdrawn = Array.isArray(b.withdrawn) ? b.withdrawn.filter((id) => typeof id === 'string' && w.optionById[id]).slice(0, 20) : [];
  let event = null;
  if (b.event?.type === 'seatsLost' && w.optionById[b.event.optionId]) event = { type: 'seatsLost', optionId: b.event.optionId };
  else if (b.event?.type === 'replan') event = { type: 'replan' };
  if (!text && !event) return { error: 'empty_request' };
  return { text, turnId, trip, w, confirmed, seats, withdrawn, event };
}

function withTimeout(p, ms) {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(Object.assign(new Error('timeout'), { name: 'AbortError' })), ms); })]).finally(() => clearTimeout(t));
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
}
