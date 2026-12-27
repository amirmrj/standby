// Fictional inventory for the Standby simulation. No real flights, fares or airlines.
// Airlines are invented. Airports are real places used only as map locations.
//
// One trip = one simulated world. worldFor(trip) builds every flight, the disruption, the held
// fallback, fares, seats and default limits for that journey from schedule templates and
// geography: block times scale with great-circle distance, local times come from each airport's
// IANA time zone on the chosen date, fares scale with route length. The default trip (Tokyo to
// London, 9 March 2027, two travellers) is the original Standby scenario, value for value.

export const AIRPORTS = {
  HND: { code: 'HND', city: 'Tokyo', name: 'Tokyo Haneda', tz: 'Asia/Tokyo', lat: 35.55, lon: 139.78, aliases: ['tokyo', 'haneda', 'japan'] },
  ICN: { code: 'ICN', city: 'Seoul', name: 'Seoul Incheon', tz: 'Asia/Seoul', lat: 37.46, lon: 126.45, aliases: ['seoul', 'incheon', 'korea'] },
  IST: { code: 'IST', city: 'Istanbul', name: 'Istanbul', tz: 'Europe/Istanbul', lat: 41.26, lon: 28.74, aliases: ['istanbul', 'turkey', 'türkiye'] },
  DXB: { code: 'DXB', city: 'Dubai', name: 'Dubai International', tz: 'Asia/Dubai', lat: 25.25, lon: 55.36, aliases: ['dubai', 'uae', 'emirates'] },
  HEL: { code: 'HEL', city: 'Helsinki', name: 'Helsinki-Vantaa', tz: 'Europe/Helsinki', lat: 60.32, lon: 24.96, aliases: ['helsinki', 'finland'] },
  DOH: { code: 'DOH', city: 'Doha', name: 'Doha Hamad', tz: 'Asia/Qatar', lat: 25.27, lon: 51.61, aliases: ['doha', 'qatar'] },
  FRA: { code: 'FRA', city: 'Frankfurt', name: 'Frankfurt', tz: 'Europe/Berlin', lat: 50.04, lon: 8.56, aliases: ['frankfurt', 'germany'] },
  AMS: { code: 'AMS', city: 'Amsterdam', name: 'Amsterdam Schiphol', tz: 'Europe/Amsterdam', lat: 52.31, lon: 4.76, aliases: ['amsterdam', 'schiphol', 'netherlands'] },
  LHR: { code: 'LHR', city: 'London', name: 'London Heathrow', tz: 'Europe/London', lat: 51.47, lon: -0.45, aliases: ['london', 'heathrow', 'uk', 'england'] },
  CDG: { code: 'CDG', city: 'Paris', name: 'Paris Charles de Gaulle', tz: 'Europe/Paris', lat: 49.01, lon: 2.55, aliases: ['paris', 'charles de gaulle', 'france'] },
};

export const CARRIERS = { NJ: 'Nightjar', SA: 'Saffron Air', BO: 'Boreal', PL: 'Pearl Line' };

export const ASIA = ['HND', 'ICN'];
export const EUROPE = ['LHR', 'CDG'];
export const ENDPOINTS = [...ASIA, ...EUROPE];
/** Valid destinations: East Asia to Europe or Europe to East Asia, never within a region. */
export const destinationsFor = (from) => (ASIA.includes(from) ? EUROPE : EUROPE.includes(from) ? ASIA : []);
export const MAX_PARTY = 6;
export const DEFAULT_TRIP = Object.freeze({ from: 'HND', to: 'LHR', date: '2027-03-09', party: 2 });
export const HARD_LIMITS = ['arriveBy', 'maxExtraTotalEUR', 'together'];
export const QUOTE_TTL_MS = 5 * 60e3;
export const MIN_CONNECT_MINUTES = 60;

// ---- time ------------------------------------------------------------------

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const formatters = new Map();
function parts(tz, utc) {
  if (!formatters.has(tz)) formatters.set(tz, new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }));
  const p = Object.fromEntries(formatters.get(tz).formatToParts(utc).map((x) => [x.type, x.value]));
  return { y: +p.year, mo: +p.month, d: +p.day, h: +p.hour, mi: +p.minute };
}
/** Local wall-clock time at an airport on its own date, so overnight arrivals roll over. */
export function utcToLocal(airport, utc) {
  const { y, mo, d, h, mi } = parts(AIRPORTS[airport].tz, utc);
  const dateKey = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const hhmm = `${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}`;
  const date = `${WEEKDAYS[new Date(Date.UTC(y, mo - 1, d)).getUTCDay()]} ${d} ${MONTHS[mo - 1]}`;
  return { hhmm, dateKey, date, label: `${date} ${hhmm}` };
}
/** Local "YYYY-MM-DD" + "HH:MM" at an airport -> UTC ms (correct across daylight-saving changes). */
export function localToUtc(airport, dateKey, hhmm) {
  const [y, mo, d] = dateKey.split('-').map(Number);
  const [h, mi] = hhmm.split(':').map(Number);
  const wall = Date.UTC(y, mo - 1, d, h, mi);
  let utc = wall;
  for (let i = 0; i < 3; i++) {
    const p = parts(AIRPORTS[airport].tz, utc);
    utc += wall - Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi);
  }
  return utc;
}
export const addDays = (dateKey, n) => new Date(Date.parse(`${dateKey}T00:00Z`) + n * 864e5).toISOString().slice(0, 10);
export const formatDateKey = (dateKey) => {
  const t = new Date(`${dateKey}T00:00Z`);
  return `${WEEKDAYS[t.getUTCDay()]} ${t.getUTCDate()} ${MONTHS[t.getUTCMonth()]}`;
};

// ---- trips -----------------------------------------------------------------

const DATE_RE = /^(20[2-3]\d)-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
/** Validate a journey. Returns {trip} or {error}. Only supported directions are accepted. */
export function normaliseTrip(t = {}) {
  const from = String(t.from ?? '').toUpperCase();
  const to = String(t.to ?? '').toUpperCase();
  if (!ENDPOINTS.includes(from)) return { error: 'Choose a departure airport in Tokyo, Seoul, London or Paris.' };
  if (!destinationsFor(from).includes(to)) return { error: `From ${AIRPORTS[from].city} this simulation flies to ${destinationsFor(from).map((c) => AIRPORTS[c].city).join(' or ')}.` };
  const date = String(t.date ?? '');
  if (!DATE_RE.test(date) || addDays(date, 0) !== date || date < '2026-01-01' || date > '2035-12-31') return { error: 'Choose a departure date between 2026 and 2035.' };
  const party = Number(t.party);
  if (!Number.isInteger(party) || party < 1 || party > MAX_PARTY) return { error: `Choose 1 to ${MAX_PARTY} travellers.` };
  return { trip: { from, to, date, party } };
}
export const tripKey = (t) => `${t.from}-${t.to}-${t.date}-${t.party}`;
export const sameTrip = (a, b) => Boolean(a && b) && tripKey(a) === tripKey(b);

// ---- schedule templates ------------------------------------------------------
// Each family flies Asia ↔ hub ↔ Europe. Minutes are block times on the template route
// (Tokyo HND, London LHR) and scale with distance for other endpoints. `west`/`east` are local
// departure times from the origin. Seat counts are what is still for sale; fares are the
// difference per traveller against their existing tickets, in cents.

const TEMPLATE = { asia: 'HND', europe: 'LHR' };
const FAMILIES = [
  {
    key: 'IST', hub: 'IST', carrier: 'NJ', asiaMin: 785, euMin: 250, west: '22:05', east: '11:30',
    first: { n: 52, seats: 4, fare: 0, plan: ['27C', '27D', '33A', '33B'], booked: true },
    seconds: [
      { n: 1981, lay: 150, adj: 0, seats: 0, fare: 0, plan: [], status: 'cancelled', booked: true, role: 'original' },
      { n: 1985, lay: 450, adj: 5, seats: 2, fare: 0, plan: ['19A', '19B'], role: 'fallback' },
      { n: 1983, lay: 315, adj: 5, seats: 4, fare: 4500, plan: ['7A', '7B', '8C', '8D'] },
    ],
  },
  { key: 'DXB', hub: 'DXB', carrier: 'SA', asiaMin: 645, euMin: 465, west: '19:55', east: '06:30',
    first: { n: 801, seats: 7, fare: 3000, plan: ['16A', '16B', '16C', '24J', '24K', '33A', '33B'] },
    seconds: [{ n: 11, lay: 175, adj: 0, seats: 2, fare: 4000, plan: ['16A', '16B'], pressure: true }] },
  { key: 'HEL', hub: 'HEL', carrier: 'BO', asiaMin: 810, euMin: 195, west: '20:50', east: '10:15',
    first: { n: 72, seats: 9, fare: 6000, plan: ['12A', '12B', '12C', '14D', '14E', '21A', '21B', '30K', '31K'] },
    seconds: [{ n: 1311, lay: 190, adj: 0, seats: 6, fare: 5750, plan: ['12A', '12B', '18C', '18D', '22A', '22B'] }] },
  { key: 'DOH', hub: 'DOH', carrier: 'PL', asiaMin: 730, euMin: 440, west: '21:00', east: '08:45',
    first: { n: 9, seats: 5, fare: 9000, plan: ['20A', '20B', '20C', '27H', '27J'] },
    seconds: [{ n: 3, lay: 125, adj: 0, seats: 3, fare: 7000, plan: ['20A', '20B', '41C'] }] },
  { key: 'FRA', hub: 'FRA', carrier: 'NJ', asiaMin: 920, euMin: 105, west: '21:40', east: '07:00',
    first: { n: 640, seats: 1, fare: 2500, plan: ['9C'] },
    seconds: [{ n: 641, lay: 110, adj: 0, seats: 9, fare: 3000, plan: ['9C', '9D', '10A', '10B', '11A', '11B', '12A', '12B', '14C'] }] },
  { key: 'AMS', hub: 'AMS', carrier: 'NJ', asiaMin: 890, euMin: 75, west: '23:30', east: '08:10',
    first: { n: 642, seats: 1, fare: 2000, plan: ['22K'] },
    seconds: [{ n: 643, lay: 80, adj: 0, seats: 8, fare: 3000, plan: ['22K', '22J', '23A', '23B', '24A', '24B', '25C', '25D'] }] },
];
const NONSTOP = { carrier: 'NJ', n: 1, min: 880, west: '20:10', east: '12:30', fare: 15000, plan: [] };
// Seats left on the nonstop, by route (it sells out on the template route).
const NONSTOP_SEATS = { 'HND-LHR': 0, 'HND-CDG': 0, 'ICN-LHR': 3, 'ICN-CDG': 2, 'LHR-HND': 0, 'CDG-HND': 4, 'LHR-ICN': 2, 'CDG-ICN': 2 };
const EASTBOUND_SPEED = 0.92; // tailwinds: Europe to Asia hops are shorter
const EASTBOUND_FARE = 1.04;

const rad = Math.PI / 180;
export function distanceKm(a, b) {
  const A = AIRPORTS[a], B = AIRPORTS[b];
  const s = Math.sin((B.lat - A.lat) * rad / 2) ** 2 + Math.cos(A.lat * rad) * Math.cos(B.lat * rad) * Math.sin((B.lon - A.lon) * rad / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(s));
}
const round5 = (m) => Math.round(m / 5) * 5;
const scaleMinutes = (min, km, templateKm) => round5(30 + (min - 30) * km / templateKm);
function hash(s) { let h = 2166136261; for (const c of s) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); } return (h >>> 0) / 2 ** 32; }

// ---- worlds ----------------------------------------------------------------

const worlds = new Map();
/** The simulated world for one validated trip. Memoised: same trip, same object. */
export function worldFor(input = DEFAULT_TRIP) {
  const { trip, error } = normaliseTrip(input);
  if (error) throw new Error(error);
  const key = tripKey(trip);
  if (!worlds.has(key)) {
    if (worlds.size > 64) worlds.clear();
    worlds.set(key, buildWorld(trip));
  }
  return worlds.get(key);
}

function buildWorld(trip) {
  const { from, to, date, party } = trip;
  const west = ASIA.includes(from);
  const asia = west ? from : to, europe = west ? to : from;
  const route = `${from}-${to}`;
  const template = route === 'HND-LHR';
  const numberShift = (europe === 'CDG' ? 10 : 0) + (asia === 'ICN' ? 20 : 0) + (west ? 0 : 1);
  const vary = (k, spread) => (template ? 1 : 1 - spread + 2 * spread * hash(`${route}:${k}`));
  const seatShift = (k, base) => (template || base < 3 ? 0 : [-1, 0, 0, 1, 2][Math.floor(hash(`${route}:seats:${k}`) * 5)]);
  // Legs flown by one carrier through one hub share a cabin layout, so a group can keep the same
  // seat codes on both legs when they are free.
  const plan = (k, base, count) => {
    if (template) return base.slice(0, count);
    const row = 6 + Math.floor(hash(`${route}:row:${k}`) * 30);
    const letters = 'ABCDEFHJK';
    return Array.from({ length: count }, (_, i) => `${row + Math.floor(i / 6)}${letters[i % 6]}`);
  };

  const flights = [];
  const add = (fl) => { flights.push(fl); return fl; };
  function flight({ carrier, n, origin, dest, depUtc, minutes, seats, fare, basePlan, extra = {} }) {
    const number = n + numberShift;
    const id = `${carrier}${number}`;
    const count = Math.max(0, seats + seatShift(id, seats));
    const cents = fare ? Math.round(fare * (west ? 1 : EASTBOUND_FARE) * extra.fareRatio * vary(`${id}:fare`, 0.08) / 50) * 50 : 0;
    delete extra.fareRatio;
    const cabin = extra.cabin; delete extra.cabin;
    return add({
      id, carrier, number: `${carrier} ${number}`, from: origin, to: dest,
      depUtc, arrUtc: depUtc + minutes * 6e4, minutes,
      seats: count, extraPerPaxCents: cents, status: 'scheduled',
      seatPlan: plan(cabin ?? id, basePlan, count), ...extra,
    });
  }

  let original = null, fallbackPair = null, pressureFlight = null;
  for (const fam of FAMILIES) {
    const asiaMin = scaleMinutes(fam.asiaMin, distanceKm(asia, fam.hub), distanceKm(TEMPLATE.asia, fam.hub));
    const euMinFor = (adj) => scaleMinutes(fam.euMin + adj, distanceKm(fam.hub, europe), distanceKm(fam.hub, TEMPLATE.europe));
    const fareRatio = (distanceKm(asia, fam.hub) + distanceKm(fam.hub, europe)) / (distanceKm(TEMPLATE.asia, fam.hub) + distanceKm(fam.hub, TEMPLATE.europe));
    const firstMin = west ? asiaMin : euMinFor(0);
    const dep = localToUtc(from, date, west ? fam.west : fam.east);
    const first = flight({
      carrier: fam.carrier, n: fam.first.n, origin: from, dest: fam.hub, depUtc: dep, minutes: firstMin,
      seats: fam.first.seats, fare: fam.first.fare, basePlan: fam.first.plan,
      extra: { fareRatio, cabin: `${fam.carrier}-${fam.hub}`, ...(fam.first.booked ? { booked: true } : {}) },
    });
    for (const s of fam.seconds) {
      const minutes = west ? euMinFor(s.adj) : round5((asiaMin + s.adj) * EASTBOUND_SPEED);
      const second = flight({
        carrier: fam.carrier, n: s.n, origin: fam.hub, dest: to, depUtc: first.arrUtc + s.lay * 6e4, minutes,
        seats: s.seats, fare: s.fare, basePlan: s.plan,
        extra: { fareRatio, cabin: `${fam.carrier}-${fam.hub}`, ...(s.status ? { status: s.status } : {}), ...(s.booked ? { booked: true } : {}), ...(s.role === 'fallback' ? { fallback: true } : {}) },
      });
      if (s.role === 'original') original = [first.id, second.id];
      if (s.role === 'fallback') fallbackPair = [first.id, second.id];
      if (s.pressure) pressureFlight = second.id;
    }
  }
  const nonstopRatio = distanceKm(asia, europe) / distanceKm(TEMPLATE.asia, TEMPLATE.europe);
  flight({
    carrier: NONSTOP.carrier, n: NONSTOP.n, origin: from, dest: to, depUtc: localToUtc(from, date, west ? NONSTOP.west : NONSTOP.east),
    minutes: round5((30 + (NONSTOP.min - 30) * nonstopRatio) * (west ? 1 : EASTBOUND_SPEED)),
    seats: NONSTOP_SEATS[route], fare: NONSTOP.fare, basePlan: NONSTOP.plan, extra: { fareRatio: nonstopRatio },
  });
  // Nonstop seat counts are authored per route, not varied.
  const ns = flights.at(-1); ns.seats = NONSTOP_SEATS[route]; ns.seatPlan = plan(ns.id, [], ns.seats);

  const flightById = Object.fromEntries(flights.map((x) => [x.id, x]));
  const letters = 'ABCDEF';
  const passengers = Array.from({ length: party }, (_, i) => ({ id: `p${i + 1}`, name: `Traveller ${i + 1}`, seat: `31${letters[i]}` }));
  const holdRow = template ? 14 : 10 + Math.floor(hash(`${route}:hold`) * 20);
  const fallbackSeats = { [fallbackPair[1]]: passengers.map((_, i) => `${holdRow}${letters[i]}`) };

  // Default limits: arrive within about an hour of the cancelled plan, €100 per traveller.
  const plannedArrival = flightById[original[1]].arrUtc;
  const deadlineUtc = Math.ceil(plannedArrival / 36e5) * 36e5 + 36e5;
  const deadline = utcToLocal(to, deadlineUtc);
  const defaults = { arriveBy: deadline.hhmm, arriveByDate: deadline.dateKey, maxExtraTotalEUR: 100 * party, together: true, avoid: [], maxConnections: 1 };

  const options = buildOptions({ flights, from, to, party });
  const optionById = Object.fromEntries(options.map((o) => [o.id, o]));
  const fallbackId = `opt-${fallbackPair.join('-')}`;
  const hubs = [...new Set(options.filter((o) => o.id !== fallbackId).flatMap((o) => o.legs.flatMap((ids) => ids.slice(0, -1).map((id) => flightById[id].to))))]
    .sort((a, b) => AIRPORTS[a].city.localeCompare(AIRPORTS[b].city));

  return Object.freeze({
    key: tripKey(trip), trip: Object.freeze({ ...trip }), route, west,
    origin: from, destination: to, pax: party, passengers,
    flights, flightById, options, optionById, fallbackId,
    original, fallback: fallbackPair, fallbackSeats, cancelledId: original[1],
    hubs, defaults,
    inventoryEvents: pressureFlight ? [{ flightId: pressureFlight, onSelect: true, seatsAfter: Math.max(0, party - 1) }] : [],
    nowUtc: flightById[original[0]].depUtc - 225 * 6e4,
    minConnectMinutes: MIN_CONNECT_MINUTES,
    quoteTtlMs: QUOTE_TTL_MS,
    title: `${AIRPORTS[from].city} → ${AIRPORTS.IST.city} → ${AIRPORTS[to].city}`,
  });
}

/** Every bookable itinerary: one-stop or nonstop for the whole party, plus splits across two paths. */
function buildOptions({ flights, from, to, party }) {
  const usable = flights.filter((x) => x.status !== 'cancelled');
  const paths = [];
  for (const a of usable) {
    if (a.from !== from) continue;
    if (a.to === to) { paths.push([a]); continue; }
    for (const b of usable) {
      if (b.from !== a.to || b.to !== to) continue;
      if (b.depUtc - a.arrUtc < MIN_CONNECT_MINUTES * 6e4) continue;
      paths.push([a, b]);
    }
  }
  const ids = (p) => p.map((x) => x.id);
  const together = paths.map((p) => ({ id: `opt-${ids(p).join('-')}`, kind: 'together', legs: [ids(p)], alloc: [party] }));
  // Splits: two paths that each have some seats but too few for everyone, and enough together.
  const cap = (p) => Math.min(...p.map((x) => x.seats));
  // The held fallback is not for sale, so it never forms part of a split.
  const low = paths.filter((p) => cap(p) >= 1 && cap(p) < party && !p.some((x) => x.fallback));
  const price = (p, n) => p.reduce((sum, x) => sum + x.extraPerPaxCents, 0) * n;
  const splits = [];
  for (let i = 0; i < low.length; i++) for (let j = i + 1; j < low.length; j++) {
    const [a, b] = cap(low[i]) >= cap(low[j]) ? [low[i], low[j]] : [low[j], low[i]];
    const first = Math.min(cap(a), party - 1), second = party - first;
    if (second < 1 || second > cap(b)) continue;
    splits.push({ id: `split-${ids(a).join('-')}+${ids(b).join('-')}`, kind: 'split', legs: [ids(a), ids(b)], alloc: [first, second], cents: price(a, first) + price(b, second) });
  }
  splits.sort((x, y) => x.cents - y.cents);
  return [...together, ...splits.slice(0, 3).map(({ cents, ...o }) => o)];
}

/** Passengers in each group of an option, in order. */
export function groupsOf(w, option) {
  let at = 0;
  return option.legs.map((flightIds, g) => {
    const who = w.passengers.slice(at, at + option.alloc[g]);
    at += option.alloc[g];
    return { who, flightIds };
  });
}
