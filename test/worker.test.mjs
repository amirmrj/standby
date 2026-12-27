// The Standby API can be mounted under a path prefix (the portfolio serves it from
// /work/standby/demo/api/*). These checks run the Worker handler with a stub AI binding.
import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { standbyApi } from '../worker/index.js';

const ctx = () => { const jobs = []; return { waitUntil: (p) => jobs.push(p), jobs }; };
const ASSETS = { fetch: async () => new Response('asset', { status: 200 }) };
const ndjson = async (res) => (await res.text()).trim().split('\n').map((l) => JSON.parse(l));

test('routes only the API under the given base', async () => {
  const env = { ASSETS };
  const base = '/work/standby/demo/';
  assert.equal(standbyApi(new Request('https://x.test/work/standby/demo/index.html'), env, ctx(), base), null);
  assert.equal(standbyApi(new Request('https://x.test/api/health'), env, ctx(), base), null);
  const health = await standbyApi(new Request('https://x.test/work/standby/demo/api/health'), env, ctx(), base);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).live, false);
  const missing = await standbyApi(new Request('https://x.test/work/standby/demo/api/nope'), env, ctx(), base);
  assert.equal(missing.status, 404);
});

test('standalone Worker keeps /api/* and serves assets otherwise', async () => {
  const env = { ASSETS, AI: {} };
  assert.equal(await (await worker.fetch(new Request('https://x.test/'), env, ctx())).text(), 'asset');
  assert.equal((await (await worker.fetch(new Request('https://x.test/api/health'), env, ctx())).json()).live, true);
});

test('a live turn under the prefix calls the AI binding and streams an outcome', async () => {
  const calls = [];
  const AI = { run: async (model, input) => { calls.push({ model, input }); return { response: 'I could not find a better option than your backup.' }; } };
  const c = ctx();
  const res = await standbyApi(new Request('https://x.test/work/standby/demo/api/agent', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://x.test' },
    body: JSON.stringify({ text: 'Find a faster route', turnId: 't1' }),
  }), { AI, STANDBY_MODEL: '@cf/test/model' }, c, '/work/standby/demo/');
  assert.equal(res.status, 200);
  const lines = await ndjson(res);
  await Promise.all(c.jobs);
  assert.ok(calls.length >= 1);
  assert.equal(calls[0].model, '@cf/test/model');
  assert.equal(lines[0].type, 'start');
  assert.equal(lines.at(-1).type, 'outcome');
});

test('cross-origin and non-JSON requests are refused', async () => {
  const AI = { run: async () => ({ response: '' }) };
  const url = 'https://x.test/work/standby/demo/api/agent';
  const cross = await standbyApi(new Request(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://evil.test' }, body: '{}' }), { AI }, ctx(), '/work/standby/demo/');
  assert.equal(cross.status, 403);
  const text = await standbyApi(new Request(url, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'hi' }), { AI }, ctx(), '/work/standby/demo/');
  assert.equal(text.status, 415);
});
