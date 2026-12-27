# Standby

**A rebooking agent for a cancelled flight connection. It compares replacement flights against the traveller's deadline, party and budget, and keeps the backup until the traveller approves a change.**

[**Open the live prototype**](https://amirmeraji.com/work/standby/demo/) · [**Read the case study**](https://amirmeraji.com/work/standby/)

![Standby awaiting approval: the globe draws the route from Tokyo to London through Helsinki, the route cards compare prices, and a printed boarding pass shows the quote](docs/standby.webp)

> All flights, fares, seats and bookings here are fictional. Nothing is really booked or paid for.

## The problem

Your connection is cancelled. Can you still arrive on time, stay together and keep within budget?

An AI agent can search faster than a stressed traveller, but it can also invent a flight, miss a limit or spend money nobody agreed to. Standby lets an agent do the searching while code enforces the limits and the traveller makes the decision. The backup booking stays held until then.

## How it works

The demo starts with two travellers flying from Tokyo to London. Their Istanbul connection is cancelled, and the backup lands at 13:55. They need to arrive by 10:00, on the same flights, for no more than €200 extra.

1. **Set the limits.** Deadline, party size, budget, whether to stay together, and airports to avoid.
2. **The agent searches.** It can only use four tools: search flights, check seats, propose an itinerary, or ask a question.
3. **Code checks every step.** Routes, prices, times, seats and limits come from code. Invented routes, prices and tools are rejected.
4. **The traveller reviews a quote.** A proposal over budget needs a separate, explicit tick, such as "Allow €35 above the €200 budget".
5. **Approval rechecks everything.** The quote, its expiry, the limits and every seat are checked again. Then the whole party moves at once, or nobody does.
6. **The pass is issued.** Only a confirmed booking gets the ISSUED stamp. If a seat sells out or the offer is declined, the pass retracts and the backup stays.

![The confirmation dialog: both flights, €235 extra, and an unticked "Allow €35 above the €200 budget" above a disabled Approve button](docs/approval.webp)

## Where the AI is, and where it isn't

| Mode | Who plans | Where it runs |
|---|---|---|
| **Guided demo** (default) | A rule-based planner. **No AI.** | In the browser. Nothing is sent to a model. |
| **Live AI** (optional) | IBM Granite 4.0 H Micro on Cloudflare Workers AI | In a Cloudflare Worker |

Both modes use the same tools and the same checks. The model chooses which tool to call and what to say. **Code, not the model, checks routes, prices, seats and limits. The traveller approves every change before anything is booked.**

A Live AI request is capped at 6 model turns, with limits per visitor and per day. If Workers AI is unavailable or refuses, the app offers the guided demo and keeps progress.

## My role

I designed and built Standby: problem framing, interaction and visual design, the Rive boarding pass and printer, and the front end with its booking rules and Worker.

## Decisions, and why

- **The model proposes, code checks, the traveller approves.** A lost seat or a broken limit can never turn into a booking the traveller did not choose.
- **The backup is held until the end.** An expired quote, a late response or a double click cannot replace it.
- **One itinerary everywhere.** The globe, route cards, confirmation, boarding pass and screen-reader text all read from one itinerary, so they cannot disagree.
- **Every step is an event.** The timeline can be replayed, rewound or branched without booking anything again.
- **Small models make small mistakes.** Testing on the live site showed the model writing almost-JSON and miscopying long option IDs. Code now repairs its arguments, gives it short IDs and replaces any note that names an internal code or a place off the route.
- **Pickers work with a keyboard and a thumb.** The airport, date, traveller and time pickers follow the arrow, Home, End and Page keys. The time can also be typed.
- **The globe rests when nobody touches it.** Its surface is drawn by a WebGL2 shader. The night map is uploaded once, and nothing renders at rest. Browsers without WebGL2 get a Canvas version.

## Tech stack

- **Front end:** vanilla JavaScript and CSS, built with Vite
- **Motion and graphics:** Rive (boarding pass and printer), WebGL2 with a Canvas fallback (globe), Web Audio (printer sound)
- **Server:** a Cloudflare Worker with Workers AI and a rate-limiting binding
- **Tests:** Node's built-in test runner

## Architecture

```mermaid
flowchart TD
  T[Traveller<br/>limits and requests] --> P{Planner}
  P -->|Guided demo| G[Rule-based policy<br/>in the browser]
  P -->|Live AI| W[Cloudflare Worker<br/>Granite on Workers AI]
  G --> H[Harness<br/>validates every tool call]
  W --> H
  H <--> E[Engine<br/>routes, prices, seats, limits]
  H -->|quote| R[Traveller reviews]
  R -->|approve| C[Recheck quote, limits and seats,<br/>then switch the whole party]
  R -->|decline| B[Backup stays held]
  C -->|a check fails| B
  C -->|all checks pass| I[Boarding pass issued]
```

| Part | Where |
|---|---|
| Fictional flights, airports and time zones | `shared/scenario.js` |
| Limits, search, seat checks, quotes and the switch | `shared/engine.js` |
| Agent loop: tools, validation and caps | `shared/harness.js` |
| Guided planner (no AI) | `shared/guided.js` |
| Event timeline: replay, rewind, branch | `shared/timeline.js`, `shared/actions.js` |
| Worker and its limits | `worker/index.js` |
| Globe | `src/globe/night-globe.js` |
| Pickers | `src/ui/pickers.js` |
| Boarding pass, printer and playback rules | `src/ticket/` |
| Tests | `test/` |

## Run it locally

You need Node.js 22.19 or later.

```bash
git clone https://github.com/amirmrj/standby.git
cd standby
npm install
npm run preview:offline
```

Open <http://127.0.0.1:8787>. This builds the app and runs the real Worker without AI, so the guided demo works with no account and no key.

**With Live AI.** You need a Cloudflare account. The requests use that account's Workers AI allowance, and usage above the free allowance is billed on paid plans.

```bash
npx wrangler login
npm run preview:worker
```

For development with hot reload, run `npm run dev`. The guided demo works there on its own.

## Environment variables

Standby needs **no secrets**. Live AI uses a Cloudflare binding (`AI` in `wrangler.jsonc`), not an API key. The settings below have defaults in `wrangler.jsonc`. To override them locally, copy `.env.example` to `.env`.

| Name | Purpose | Required | Example |
|---|---|---|---|
| `STANDBY_MODEL` | Workers AI model for Live AI | Optional | `@cf/ibm-granite/granite-4.0-h-micro` (default) |
| `STANDBY_MAX_TOKENS` | Output tokens per model turn, up to 512 | Optional | `320` (default) |
| `STANDBY_DAILY_CAP` | Live requests per Worker instance per day | Optional | `250` (default) |
| `STANDBY_PER_VISITOR_10MIN` | Live requests per visitor per 10 minutes | Optional | `12` (default) |

## Tests

```bash
npm test
```

56 tests, with no account and no network calls. They cover:

- the booking rules: lost seats, expired quotes, budget exceptions, declined and duplicate approvals;
- the agent harness: invented routes, prices and tools are rejected, and near-JSON from a small model is repaired;
- trips in all eight directions, with local time zones and daylight saving;
- the timeline: replaying never repeats a booking;
- the boarding pass: what it prints, when it plays, and when it retracts;
- the Worker: routing, input limits, rate limits and quota errors, using a stand-in for the model.

## Status and limitations

Standby is a **working prototype** on fictional flights, fares and seats.

- It has not been tested with users, on real phones, in Safari or Firefox, or with a screen reader.
- It has been run in Chromium on desktop and on emulated phones.
- Live AI has been checked on a handful of requests, not every phrasing.
- The trips cover Tokyo or Seoul to and from London or Paris, for 1 to 6 travellers.
- The daily cap is counted per Worker instance, so it is a backstop and not an exact limit.

## Licence

My code is released under the [MIT licence](LICENSE). **The licence does not cover these files**, which are here so the prototype runs:

| Files | Terms |
|---|---|
| `src/ticket/standby/Standby.riv`, `src/ticket/standby/Standby.wav`, `src/ticket/scenes/*.png` | The boarding pass, printer, sound and city artwork. Not licensed for reuse. |
| `docs/*.webp` | Screenshots of the prototype. Not licensed for reuse. |
| `src/assets/Geist-Variable.woff2`, `src/assets/GeistMono-Medium.ttf`, and the Geist font inside `Standby.riv` | Geist by Vercel with basement.studio, [SIL Open Font License 1.1](src/assets/Geist-License.txt) |
| `src/assets/night.jpg` | NASA Earth Observatory, Black Marble 2016. NASA does not endorse this project. |

The Rive runtime is under the [MIT licence](src/ticket/standby/Rive-License.txt). Other npm dependencies keep their own licences.

## About me

I'm **Amir Meraji**, a product engineer in London. I design and build AI products end to end.

[amirmeraji.com](https://amirmeraji.com) · [hello@amirmeraji.com](mailto:hello@amirmeraji.com)
