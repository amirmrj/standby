// "Guided demo · no AI": a small rule-based reader and planner. It drives the same harness and
// validators as the live model, so every guided step is checked by code too. It is never shown as AI.
import { resolveAirport } from './engine.js';
import { AIRPORTS, formatDateKey } from './scenario.js';

const groupWord = (n) => (n === 1 ? 'you' : n === 2 ? 'both of you' : `all ${n} of you`);

const NUM_WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };

/** Read a request into partial constraints. Returns {args, question?, understood:[...]}. */
export function parseRequest(text, w) {
  const dest = w ? AIRPORTS[w.destination].city : 'your destination';
  const day = w ? formatDateKey(w.defaults.arriveByDate).split(' ')[0] : 'that day';
  const group = groupWord(w?.pax ?? 2);
  const t = ` ${String(text).toLowerCase().replace(/[’']/g, "'")} `;
  const args = {};
  const understood = [];
  let question = null;

  // Deadline
  let m;
  if (/\bnoon\b|\bmidday\b|\blunch ?time\b/.test(t)) args.arriveBy = '12:00';
  else if ((m = t.match(/\b(?:by|before|until|no later than|arrive(?: by| at)?|land(?: by)?)\s+(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?/))) {
    let h = NUM_WORDS[m[1]] ?? Number(m[1]);
    const mm = m[2] ?? '00';
    if (m[3]?.startsWith('p') && h < 12) h += 12;
    if (h >= 0 && h <= 23) args.arriveBy = `${String(h).padStart(2, '0')}:${mm}`;
  } else if (/\b(a bit later|later is fine|can be late|arrive later|later arrival)\b/.test(t)) {
    question = { question: `How late can you arrive in ${dest} on ${day}?`, choices: ['By 11:00', 'By 12:00', 'Any time that day'] };
  }
  if (/\bany ?time\b/.test(t)) args.arriveBy = '23:59';

  // Budget
  if ((m = t.match(/(?:€|eur\s?|euros?\s)(\d{2,4})|(\d{2,4})\s?(?:€|eur\b|euros?\b)/))) {
    args.maxExtraTotalEUR = Number(m[1] ?? m[2]);
  } else if ((m = t.match(/budget (?:of |to |is )?(\d{2,4})/))) {
    args.maxExtraTotalEUR = Number(m[1]);
  } else if (/\b(spend more|more money|bigger budget|pay more)\b/.test(t)) {
    const budget = w?.defaults.maxExtraTotalEUR ?? 200;
    question = question ?? { question: `What is the most you will pay in total for ${group}?`, choices: [`€${budget + 50}`, `€${budget + 100}`, `Keep €${budget}`] };
  }

  // Together
  if (/\b(separately|split up|split us|different flights|don't need to be together|do not need to be together|apart is fine|can be split)\b/.test(t)) args.together = false;
  else if (/\btogether\b|\bsame flights?\b/.test(t)) args.together = true;

  // Avoid
  const avoid = [];
  for (const mm2 of t.matchAll(/\b(?:avoid|avoiding|not via|not through|no|skip|without|except)\s+([a-zà-ÿ]+)(?:\s*(?:,|and|or)\s*([a-zà-ÿ]+))?/g)) {
    for (const w of [mm2[1], mm2[2]]) { const a = resolveAirport(w ?? ''); if (a) avoid.push(a); }
  }
  if (avoid.length) args.avoid = avoid.join(',');

  for (const [k, v] of Object.entries(args)) understood.push(`${k}: ${v}`);
  const destWord = dest.toLowerCase();
  if (!Object.keys(args).length && !question && t.trim() && !/\b(plan|replan|try again|go|find|rebook|help|faster|cheaper|earlier)\b/.test(t) && !t.includes(destWord)) {
    question = { question: 'I can only help rebook this trip. What should change: arrival time, budget, travelling together, or a place to avoid?', choices: ['Arrive by noon', 'Avoid Dubai', `Keep €${w?.defaults.maxExtraTotalEUR ?? 200}`] };
  }
  return { args, question, understood };
}

/** A deterministic policy with the same interface as the model adapter. */
export function createGuidedPolicy(text, w) {
  const parsed = parseRequest(text, w);
  const group = groupWord(w?.pax ?? 2);
  let step = 0;
  return async (messages) => {
    step += 1;
    const lastTool = [...messages].reverse().find((m) => m.role === 'tool');
    const last = lastTool ? JSON.parse(lastTool.content) : null;
    if (parsed.question && step === 1) return { calls: [{ name: 'askForClarification', arguments: { question: parsed.question.question, choices: parsed.question.choices.join('|') } }] };
    if (!last || lastTool.name === 'checkSeats' && last.quote === 'expired') {
      return { calls: [{ name: 'searchFlights', arguments: parsed.args }] };
    }
    if (lastTool.name === 'searchFlights') {
      const ok = last.options.filter((o) => o.ok && o.optionId !== w?.fallbackId);
      // Nothing fits: propose the smallest budget exception, never a route that breaks another limit.
      const overBy = (o) => Number(o.issues[0].match(/is €([\d.]+) over/)?.[1] ?? Infinity);
      const pick = ok[0] ?? last.options.filter((o) => o.issues.length === 1 && o.issues[0].includes('over your')).sort((a, b) => overBy(a) - overBy(b))[0];
      if (!pick) return { calls: [{ name: 'askForClarification', arguments: { question: 'Nothing fits every limit. Keep the fallback, or relax one limit?', choices: 'Keep fallback|Arrive by noon|Raise budget' } }] };
      return { calls: [{ name: 'checkSeats', arguments: { optionId: pick.optionId } }], pick };
    }
    if (lastTool.name === 'checkSeats') {
      if (!last.ok) return { calls: [{ name: 'searchFlights', arguments: parsed.args }] };
      const search = [...messages].reverse().find((m) => m.role === 'tool' && m.name === 'searchFlights');
      const opt = JSON.parse(search.content).options.find((o) => o.optionId === last.optionId);
      const over = opt.issues.find((i) => i.includes('over your'));
      const overage = over ? Number(over.match(/is €([\d.]+) over/)[1]) : undefined;
      const via = opt.route.split(' + ')[0].split('–').slice(1, -1).map((c) => AIRPORTS[c]?.city).join(', ');
      const how = opt.route.includes(' + ') ? 'split across two routes' : via ? `via ${via}, ${group} together` : `nonstop, ${group} together`;
      const lead = how[0].toUpperCase() + how.slice(1);
      return { calls: [{ name: 'proposeItinerary', arguments: { optionId: opt.optionId, message: over ? `${lead}. It needs your OK for a €${Number.isInteger(overage) ? overage : overage.toFixed(2)} exception.` : `${lead}, within your limits.`, budgetExceptionEUR: overage } }] };
    }
    return { calls: [] };
  };
}
