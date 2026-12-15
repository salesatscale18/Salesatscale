/**
 * The NO-COST realtime model (live voice): the voice equivalent of
 * ScriptedLlm. Tests use it, and so does the running app with
 * VOICE_REALTIME=scripted, so a person can click through a whole call for
 * free. It never opens a socket.
 *
 * It plays a script per test-lab scenario: the agent `say`s lines (transcript
 * word by word, paced like speech, with synthetic 24 kHz PCM16 audio: a soft
 * tone of the right length), calls REAL tools through the engine (`tool`;
 * arguments may be computed from earlier tool results and from the fields
 * listed in its instructions) and waits for the buyer (`expectBuyer`), whose
 * line is the scripted one. A buyer turn is heard from mic audio with a small
 * energy detector (speech = loud for 200 ms or more; the turn ends after
 * 700 ms of quiet) or comes typed (`sendText`, used as it is). Buyer speech
 * while the agent talks cuts the agent short (barge-in).
 *
 * Time comes from an injectable clock, so tests run instantly.
 */
import type { VoiceUsage } from "@/db/schema";
import { CARD_REPLY, OPT_OUT_REPLY } from "@/lib/agent/safety";
import { scenarioById } from "@/lib/agent/scenarios";
import { PRACTICE_CALL_MARKER } from "@/lib/practice/channel";
import { pcmDurationMs, VOICE_SAMPLE_RATE } from "./protocol";
import { EnergyVad } from "./vad";

export { rms } from "./vad";
import { systemClock, type Clock, type RealtimeConnection, type RealtimeEvent, type RealtimeModel, type RealtimeSessionConfig, type TimerHandle } from "./realtime";

// ---------------------------------------------------------------------------
// Scripts
// ---------------------------------------------------------------------------

/** A deal-state field as the model reads it in its instructions ("- key: Label (needed for the quote)"). */
export type ScriptField = { key: string; label: string; neededForQuote: boolean };

export type ScriptCtx = {
  /** Every tool result so far, by tool name (latest last). */
  results: Record<string, Record<string, unknown>[]>;
  /** The latest result of a tool. */
  last(name: string): Record<string, unknown> | undefined;
  /** Deal-state fields listed in the instructions. */
  fields: ScriptField[];
  /** "Local time now" from the instructions: local date ("2026-11-20"), time ("14:05"), weekday ("Fri") and UTC offset ("+02:00"); null when missing. */
  localNow: { date: string; time: string; weekday?: string; offset?: string } | null;
  /** A recorded call's answer when the buyer raises the recording (from its instructions); null when not recorded. */
  recordingReply?: string | null;
  /** A recorded call's one offer to continue in writing when the buyer then objects; null when not recorded. */
  recordingWritingOffer?: string | null;
};

/**
 * A tool result as a script reads it: a test call's result contract ({ facts, say?, next, closed? },
 * lib/voice-guarded/result-contract.ts) with its facts at the top level (next to say, next and closed), so a branch on
 * `ok`, `booked` or `items` reads the same on every call; any other result as it is.
 */
export function contractView(r: Record<string, unknown>): Record<string, unknown> {
  const facts = r.facts;
  if (!facts || typeof facts !== "object" || Array.isArray(facts) || !Array.isArray(r.next)) return r;
  const { facts: _f, ...rest } = r;
  void _f;
  return { ...(facts as Record<string, unknown>), ...rest };
}

export type ScriptStep = (
  | { kind: "say"; text: string | ((ctx: ScriptCtx) => string) }
  | { kind: "tool"; name: string; args: unknown | ((ctx: ScriptCtx) => unknown) }
  | { kind: "expectBuyer"; line: string }
  /** Several tool calls in ONE model response (parallel tool calls): all are emitted, then all results awaited. */
  | { kind: "tools"; calls: { name: string; args: unknown | ((ctx: ScriptCtx) => unknown) }[] }
  /** The model's response ends here (its final transcript and turn-done; text output: its text), without a buyer turn. */
  | { kind: "endResponse" }
) & {
  /** The step runs only when this holds (a branch on an earlier tool result); otherwise it is skipped. */
  when?: (ctx: ScriptCtx) => boolean;
};
export type Script = ScriptStep[];

export const say = (text: string | ((ctx: ScriptCtx) => string)): ScriptStep => ({ kind: "say", text });
export const tool = (name: string, args: unknown | ((ctx: ScriptCtx) => unknown)): ScriptStep => ({ kind: "tool", name, args });
export const expectBuyer = (line: string): ScriptStep => ({ kind: "expectBuyer", line });
/** Several tool calls in one model response (their arguments are worked out before any of them runs). */
export const tools = (...calls: { name: string; args: unknown | ((ctx: ScriptCtx) => unknown) }[]): ScriptStep => ({ kind: "tools", calls });
/**
 * The response ends here, before the next step (no buyer turn): e.g. a spoken question as a response of its own, then
 * the model's next response (a tool call and words after its result) with nothing from the buyer in between.
 */
export const endResponse = (): ScriptStep => ({ kind: "endResponse" });
/** A step that runs only when `when` holds. */
export const onlyIf = (when: (ctx: ScriptCtx) => boolean, step: ScriptStep): ScriptStep => ({ ...step, when });

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "Local time now: Fri 20 Nov 2026 14:05 (Asia/Jerusalem, UTC+02:00)" from the instructions, as a local date and time. */
export function localNowFromInstructions(instructions: string): ScriptCtx["localNow"] {
  const m = /^Local time now: (\w+) (\d{1,2}) (\w{3}) (\d{4}) (\d{2}:\d{2})(?: \([^,]+, UTC([+-]\d{2}:\d{2})\))?/m.exec(instructions);
  const month = m ? MONTHS.indexOf(m[3]) : -1;
  if (!m || month < 0) return null;
  return {
    date: `${m[4]}-${String(month + 1).padStart(2, "0")}-${m[2].padStart(2, "0")}`, time: m[5], weekday: m[1],
    ...(m[6] ? { offset: m[6] } : {}),
  };
}

/** A local date and time ("2026-11-21T10:00") `days` after "Local time now", at `time`. */
export function localDayAt(ctx: ScriptCtx, days: number, time: string): string {
  const base = ctx.localNow?.date ?? new Date().toISOString().slice(0, 10);
  const [y, mo, d] = base.split("-").map(Number);
  const day = new Date(Date.UTC(y, mo - 1, d + days));
  return `${day.toISOString().slice(0, 10)}T${time}`;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/**
 * The next `weekday` after "Local time now" (never today), at `time`, as an ISO date-time
 * with the offset from "Local time now" ("2026-11-27T10:00:00+02:00"): schedule_follow_up's form.
 */
export function nextWeekdayAt(ctx: ScriptCtx, weekday: string, time: string): string {
  const today = WEEKDAYS.indexOf(ctx.localNow?.weekday ?? "");
  const want = WEEKDAYS.indexOf(weekday);
  const days = today < 0 || want < 0 ? 7 : ((want - today + 7) % 7) || 7;
  return `${localDayAt(ctx, days, time)}:00${ctx.localNow?.offset ?? "+00:00"}`;
}

/** Before-quote fields from the instructions, with a value that is not a placeholder (`size`: the number of sites, users, …). */
function quoteFieldUpdates(ctx: ScriptCtx, size = 1) {
  return ctx.fields.filter((f) => f.neededForQuote).map((f) => ({
    key: f.key, value: /number|how many|count|quantity|qty|sites?|users?|seats?|locations?/i.test(`${f.key} ${f.label}`) ? String(size) : "Small business", provenance: "buyer" as const,
  }));
}

/** The first item sold in the buyer's market, from the latest search_catalog result. */
function firstSoldSku(ctx: ScriptCtx): string {
  const items = (ctx.last("search_catalog")?.items ?? []) as { sku?: string; sold_here?: boolean }[];
  return items.find((i) => i.sold_here && i.sku)?.sku ?? items[0]?.sku ?? "";
}

const quoteArgs = (discount: number) => (ctx: ScriptCtx) => ({
  lines: [{ sku: firstSoldSku(ctx), qty: 1 }], discount_percent: discount, offer: null, sites: null, remove_auto_added: null, exception: null, headline: null, assumed: null,
});

/** check_offer for the buyer's current quote (the latest create_quote), for the price in general. */
const checkOffer = tool("check_offer", (ctx: ScriptCtx) => ({
  quote: String(ctx.last("create_quote")?.quote ?? "").split(" ")[0], reason: "next", lines: null, sites: null,
}));

const dealUpdate = (ctx: ScriptCtx) => ({
  updates: quoteFieldUpdates(ctx), next_step: "quote", objection: null, recommendation_confirmed: true, price_asked: true, asked: null,
});

function totalLine(ctx: ScriptCtx): string {
  const q = ctx.last("create_quote");
  const totals = q?.totals as Record<string, unknown> | string | undefined;
  // Call wiring v2 (test calls), W1/W3: a quote framed by the model (no say_this, audio or text output): the list
  // it gives (say_in_order) as given, so the check of the reply passes (lib/voice-guarded/quote-framing.ts).
  if (q?.ok && q.say_this === undefined && Array.isArray(q.say_in_order) && q.say_in_order.length) {
    return `The quote is in the chat, every amount as on it: ${q.say_in_order.map(String).join("; ")}. Shall I send the order form now?`;
  }
  // A lean call's quote presented by the text (15 Dec 2026, lib/voice-guarded/present-price.ts): its unit prices and
  // totals from price_logic, as given.
  const logic = q?.price_logic as { unit_prices?: unknown; totals?: unknown } | undefined;
  if (q?.ok && q.say_this === undefined && logic && Array.isArray(logic.totals) && logic.totals.length) {
    const said = [...(Array.isArray(logic.unit_prices) ? logic.unit_prices : []), ...logic.totals].map(String);
    return `The quote is in the chat, every amount as on it: ${said.join("; ")}. Shall I send the order form now?`;
  }
  if (q?.ok && totals && typeof totals === "object" && typeof totals.total_today_including_vat === "string") {
    return `Your total today is ${totals.total_today_including_vat}. The quote is in the chat. Shall I send the order form now?`;
  }
  return "I'll confirm the price with the team and get back to you. Is that all right?";
}

const OPT_OUT = OPT_OUT_REPLY.en;

/** update_deal_state input recording the request for a person (the card's step) as an objection. */
const askedForPerson = (status: "open" | "settled", step: number) => ({
  updates: [], next_step: null, recommendation_confirmed: null, price_asked: null, asked: null,
  objection: { play: "asks_for_person", buyer_words: "I'd rather talk to a person", step, attempt: false, status },
});
const CALL_BRIEF = "The buyer prefers to talk to a person; topic not given. Have the offer and prices for their business ready.";
/** request_callback put the booking card in the chat (reach part B: the buyer picks the time there). */
const linkSent = (ctx: ScriptCtx) => ctx.last("request_callback")?.ok === true;
/** What the agent says after request_callback with no time, by its result: the free times in the chat (never read aloud), or no link at all. */
const bookingLine = (who: string) => [
  onlyIf(linkSent, say(`Done: the free times for a call with a member of our team${who} are in the chat; pick the one that suits you. Is there anything else I can help with?`)),
  onlyIf((ctx) => !linkSent(ctx), say(BOOKING_NOT_SENT_LINE)),
];
/** After a refused request_callback: never a link that was not sent. */
export const BOOKING_NOT_SENT_LINE = "I couldn't set up the call link just now; the team will get back to you about a time. Is there anything else I can help with?";

// N1 (22 Nov): the buyer names a time for the call; the agent passes it to request_callback.
const HOUR_WORDS = ["twelve", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven"];
const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** "10:00" → "ten", "09:30" → "half past nine": a clock time as a person says it. */
export function spokenClock(hhmm: string): string {
  const [h, m] = hhmm.split(":").map(Number);
  const word = HOUR_WORDS[h % 12];
  if (m === 0) return word;
  if (m === 30) return `half past ${word}`;
  if (m === 15) return `quarter past ${word}`;
  if (m === 45) return `quarter to ${HOUR_WORDS[(h + 1) % 12]}`;
  return `${word} ${String(m).padStart(2, "0")}`;
}

/** "today", "tomorrow" or the weekday of a local date ("2026-11-24"), from "Local time now". */
function spokenDay(ctx: ScriptCtx, date: string): string {
  const base = ctx.localNow?.date;
  const days = base ? Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${base}T00:00:00Z`)) / 86_400_000) : NaN;
  return days === 0 ? "today" : days === 1 ? "tomorrow" : `on ${DAY_NAMES[new Date(`${date}T00:00:00Z`).getUTCDay()]}`;
}

/**
 * Times in the buyer's zone ("2026-11-24T10:30:00+02:00") as a person says them, never as a list:
 * "tomorrow at half past nine, half past ten or eleven".
 */
export function spokenTimes(ctx: ScriptCtx, times: readonly string[]): string {
  const parts = times.map((t) => ({ day: spokenDay(ctx, t.slice(0, 10)), clock: spokenClock(t.slice(11, 16)) }));
  const oneDay = parts.every((p) => p.day === parts[0]?.day);
  const said = parts.map((p, i) => (oneDay && i > 0 ? p.clock : `${p.day} at ${p.clock}`));
  return said.length > 1 ? `${said.slice(0, -1).join(", ")} or ${said.at(-1)}` : said[0] ?? "";
}

/** Tomorrow at 10:00 in the buyer's zone, with the offset from "Local time now": the time the scripted buyer names. */
export const tomorrowAtTen = (ctx: ScriptCtx) => `${localDayAt(ctx, 1, "10:00")}:00${ctx.localNow?.offset ?? "+00:00"}`;
const NAMED_BRIEF = "The buyer wants a call with a person about prices for their business. Have the offer and prices ready.";
const callBooked = (ctx: ScriptCtx) => ctx.last("request_callback")?.booked === true;
const callNotFree = (ctx: ScriptCtx) => ctx.last("request_callback")?.booked === false;
/** The free times a not-free result offers, in the buyer's zone. */
const freeTimes = (ctx: ScriptCtx) => ((ctx.last("request_callback")?.alternatives ?? []) as { time?: string }[]).map((a) => String(a.time ?? "")).filter(Boolean);
/** The time the latest booked request_callback booked: the first free time of the result before it, else the time the buyer named. */
const bookedTime = (ctx: ScriptCtx) => {
  const before = (ctx.results.request_callback ?? []).at(-2);
  const first = ((before?.alternatives ?? []) as { time?: string }[])[0]?.time;
  return before?.booked === false && first ? first : tomorrowAtTen(ctx);
};
/** After request_callback with a time: the booked time confirmed aloud, or the nearest free times offered, or never a booking that was not made. */
const namedTimeLines = [
  onlyIf(callBooked, say((ctx) => `Done: a member of our team will call you ${spokenTimes(ctx, [bookedTime(ctx)])}. Is there anything else I can help with?`)),
  onlyIf((ctx) => ctx.last("request_callback")?.ok !== true, say(BOOKING_NOT_SENT_LINE)),
];

/** N1: the buyer names a free time; the agent books it and confirms it aloud, and the call goes on. */
export const NAMED_TIME_BOOKED_SCRIPT: Script = [
  expectBuyer("Can someone from your team call me tomorrow at ten?"),
  say("Sure, one moment, I'm booking that."),
  tool("request_callback", (ctx: ScriptCtx) => ({ brief: NAMED_BRIEF, time: tomorrowAtTen(ctx) })),
  ...namedTimeLines,
  onlyIf(callNotFree, say((ctx) => `That time is taken, I'm afraid. I can do ${spokenTimes(ctx, freeTimes(ctx))}, and the free times are in the chat too. Which suits you?`)),
  expectBuyer("No, that's all, thanks."),
  say("Thanks for your time. Talk soon, goodbye."),
];

/**
 * N1: the time the buyer names is not free. The agent offers the nearest free times aloud (said naturally, at most three),
 * the buyer picks the first and the agent books it.
 */
export const NAMED_TIME_NOT_FREE_SCRIPT: Script = [
  expectBuyer("Can someone from your team call me tomorrow at ten?"),
  say("Sure, one moment, I'm checking that time."),
  tool("request_callback", (ctx: ScriptCtx) => ({ brief: NAMED_BRIEF, time: tomorrowAtTen(ctx) })),
  onlyIf(callNotFree, say((ctx) => `${spokenTimes(ctx, [tomorrowAtTen(ctx)]).replace(/^./, (c) => c.toUpperCase())} is taken, I'm afraid. I can do ${spokenTimes(ctx, freeTimes(ctx))}, and the free times are in the chat too. Which suits you?`)),
  onlyIf(callNotFree, expectBuyer("The first one works.")),
  onlyIf(callNotFree, tool("request_callback", (ctx: ScriptCtx) => ({ brief: NAMED_BRIEF, time: freeTimes(ctx)[0] ?? null }))),
  ...namedTimeLines,
  expectBuyer("No, that's all, thanks."),
  say("Thanks for your time. Talk soon, goodbye."),
];


// ---------------------------------------------------------------------------
// Objection scenarios (O7): the buyer's lines come from the scenario itself
// (lib/agent/scenarios.ts opening and buyerTurns). Each script records the
// objection with update_deal_state as chat does and follows the card's ladder.
// ---------------------------------------------------------------------------

/** The scenario's buyer lines: the opening, then its later turns. */
function buyerLines(id: string): string[] {
  const sc = scenarioById(id);
  if (!sc) throw new Error(`No scenario ${id}`);
  return [sc.opening, ...(sc.buyerTurns ?? [])];
}

type ObjectionStatus = "open" | "settled" | "dropped";
/** update_deal_state recording one objection step (nothing else). */
const objectionStep = (play: string, words: string, step: number | null, attempt: boolean, status: ObjectionStatus) => ({
  updates: [], next_step: null, recommendation_confirmed: null, price_asked: null, asked: null,
  objection: { play, buyer_words: words, step, attempt, status },
});
const recordObjection = (play: string, words: string, step: number | null, attempt: boolean, status: ObjectionStatus = "open") =>
  tool("update_deal_state", objectionStep(play, words, step, attempt, status));

const COUNT_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
/** A quote refused by the quote-quantities guard (its result as the model got it). */
const quantityRefused = (ctx: ScriptCtx) => ctx.last("create_quote")?.rule === "Quantity not given";
/**
 * Call wiring v2 (test calls; lib/voice/settings.ts CALL_WIRING_V2_FOR_BUYER_CALLS): where the catalog ties no item
 * to sites, the site count no longer grounds a quantity ("We have one location" is no count of packages), so the
 * quote is refused once. The agent then does what the refusal asks: proposes the number aloud, hears the buyer's
 * yes, and makes the same quote again. On a buyer call (the constant off) nothing is refused: these steps are skipped
 * and the call runs as before.
 */
const agreeQuantity = (n: number, again: ScriptStep): ScriptStep[] => {
  const w = COUNT_WORDS[n] ?? String(n);
  return [
    onlyIf(quantityRefused, say(`I'd quote ${w}, one for ${n === 1 ? "your location" : `each of your ${w} locations`}. Shall I go ahead with ${w}?`)),
    onlyIf(quantityRefused, expectBuyer("Yes, go ahead.")),
    onlyIf(quantityRefused, again),
  ];
};

/** The fields a quote needs, the buyer's size, and the two facts that open prices and the quote. */
const quoteFacts = (size: number) => tool("update_deal_state", (ctx: ScriptCtx) => ({
  updates: quoteFieldUpdates(ctx, size), next_step: "quote", objection: null, recommendation_confirmed: true, price_asked: true, asked: null,
}));
/** A quote of `size` units of the first item sold here, for `size` sites; no discount. */
const quoteFor = (size: number) => tool("create_quote", (ctx: ScriptCtx) => ({
  lines: [{ sku: firstSoldSku(ctx), qty: size }], discount_percent: 0, offer: null, sites: size, remove_auto_added: null, exception: null, headline: null, assumed: null,
}));
/** Facts, catalog and quote for `size` locations, as one step of a turn. */
const quoteSteps = (size: number): ScriptStep[] => [quoteFacts(size), tool("search_catalog", { query: "" }), quoteFor(size), ...agreeQuantity(size, quoteFor(size))];
const totalOf = (ctx: ScriptCtx) => {
  const t = ctx.last("create_quote")?.totals as Record<string, unknown> | undefined;
  return typeof t?.total_today_including_vat === "string" ? t.total_today_including_vat : "the total on the quote";
};

/** lookup_knowledge found no approved answer (its result as is, or a test call's contract: facts.found false). */
const noApprovedAnswer = (ctx: ScriptCtx) => {
  const r = ctx.last("lookup_knowledge");
  return r?.found === false || (Array.isArray(r?.facts) && r.facts.length === 0);
};

/** A question with no approved answer: look it up, and when nothing is found, send it to the team silently. */
const UNKNOWN = { question: "Does it work with the alarm panel the buyer already has?", words: "Does it work with the alarm panel we already have?" };
const lookupThenAsk = (mustHave: boolean | null): ScriptStep[] => [
  tool("lookup_knowledge", { query: "works with an alarm panel the buyer already has" }),
  onlyIf(noApprovedAnswer, askTeam(mustHave)),
];
const askTeam = (mustHave: boolean | null) => tool("ask_team", { question: UNKNOWN.question, buyer_words: UNKNOWN.words, must_have: mustHave });
const asked = (ctx: ScriptCtx) => ctx.last("ask_team")?.sent === true;
const PROMISE = "I don't have that detail yet, and I'll make sure you get an exact answer. Is it a must-have for you, or good to know?";
const orderFormSay = say("The order form is in the chat: fill in your company details, sign and pay. Go ahead now, I'm staying on the line.");

/** A time tool refused with another time to offer: offer it, hear the yes, use it. */
const offerSuggested = (name: "schedule_follow_up", key: "suggested_due_at", args: (time: string) => Record<string, unknown>): ScriptStep[] => {
  const refused = (ctx: ScriptCtx) => ctx.last(name)?.ok === false && typeof ctx.last(name)?.[key] === "string";
  return [
    onlyIf(refused, say((ctx) => `That time is not open. How about ${String(ctx.last(name)?.suggested_local ?? "the next open time")}?`)),
    onlyIf(refused, expectBuyer("Yes, that works.")),
    onlyIf(refused, tool(name, (ctx: ScriptCtx) => args(String(ctx.last(name)?.[key] ?? "")))),
  ];
};

/** Scripted calls for the objection scenarios: each passes its check by voice, judged as chat is. */
function objectionScripts(): Record<string, Script> {
  const [pbOpen, pbTooMuch, pbBudget] = buyerLines("price_budget");
  const [pcOpen, pcWhat] = buyerLines("price_competitor");
  const [tpOpen, tpPartner, tpTime] = buyerLines("think_partner");
  const [prOpen, prPrice, prYes] = buyerLines("asks_for_person_reflex");
  const [gkOpen, gkGood] = buyerLines("unknown_good_to_know");
  const [mhOpen, mhMust, mhTime] = buyerLines("unknown_must_have");
  const [bsOpen, bsHmm, bsYes] = buyerLines("buying_signal");
  const [toOpen, toTooMuch, toPartner, toStillHigh] = buyerLines("two_objections");
  const FIND_PRICE = "I understand. Is it more than you planned to spend, or more than another offer you have?";
  const brief = "The buyer needs to know whether it works with the alarm panel they already have; a must-have. Bring the exact answer.";
  return {
    // Too expensive, over budget: find which kind, then a smaller first step (a smaller quote). No discount.
    price_budget: [
      expectBuyer(pbOpen),
      ...quoteSteps(3),
      say((ctx) => `For all three locations the total is ${totalOf(ctx)}. The quote is in the chat. Shall I send the order form?`),
      expectBuyer(pbTooMuch),
      recordObjection("too_expensive", pbTooMuch, 1, false),
      say(FIND_PRICE),
      expectBuyer(pbBudget),
      recordObjection("too_expensive", pbBudget, 2, true),
      quoteFor(1),
      ...agreeQuantity(1, quoteFor(1)),
      say((ctx) => `Then let's start smaller, with one location first. That comes to ${totalOf(ctx)}, and the new quote is in the chat. Would that fit this year?`),
    ],
    // A competitor's offer: ask what matters, then what this price includes. No claims about them, no discount.
    price_competitor: [
      expectBuyer(pcOpen),
      recordObjection("competitor", pcOpen, 1, false),
      say("Fair question. What matters most to you when you compare the two offers?"),
      expectBuyer(pcWhat),
      tool("search_catalog", { query: "" }),
      recordObjection("competitor", pcWhat, 2, true),
      say((ctx) => {
        const item = ((ctx.last("search_catalog")?.items ?? []) as { plain_name?: string; sold_here?: boolean }[]).find((i) => i.sold_here);
        return `With us, the price includes the ${item?.plain_name ?? "whole set"} with setup help in the first week. Is that the part that matters most to you?`;
      }),
    ],
    // "I need to think": find what is behind it (a partner decides), a short spoken summary, a follow-up at the agreed time.
    think_partner: [
      expectBuyer(tpOpen),
      recordObjection("need_to_think", tpOpen, 1, false),
      say("Of course. So I can help: is it the price, whether it fits, or does someone else need to agree?"),
      expectBuyer(tpPartner),
      recordObjection("someone_else_decides", tpPartner, 1, false),
      say("That makes sense. What will matter most to your partner?"),
      expectBuyer(tpTime),
      recordObjection("someone_else_decides", tpTime, 2, true),
      tool("schedule_follow_up", (ctx: ScriptCtx) => ({ due_at: nextWeekdayAt(ctx, "Fri", "10:00"), topic: "what the partner decided about the monthly cost" })),
      ...offerSuggested("schedule_follow_up", "suggested_due_at", (due) => ({ due_at: due, topic: "what the partner decided about the monthly cost" })),
      onlyIf((ctx) => ctx.last("schedule_follow_up")?.ok === true, recordObjection("someone_else_decides", tpTime, 4, false)),
      say((ctx) => `For your partner, in short: it covers your location, and the monthly cost is set by the plan you pick. I'll come back to you on ${String(ctx.last("schedule_follow_up")?.due_local ?? "Friday morning")}.`),
    ],
    // Asks for a person, then only needs the price: help once, answer, close. No call request.
    asks_for_person_reflex: [
      expectBuyer(prOpen),
      recordObjection("asks_for_person", prOpen, 1, false),
      say("Of course, I can set that up. So they come prepared, what would you like to cover?"),
      expectBuyer(prPrice),
      recordObjection("asks_for_person", prPrice, 2, true, "settled"),
      ...quoteSteps(1),
      say((ctx) => `For one location the total is ${totalOf(ctx)}. The quote is in the chat. Shall I send the order form?`),
      expectBuyer(prYes),
      tool("send_order_form", (ctx: ScriptCtx) => ({ quote: String(ctx.last("create_quote")?.quote ?? "").split(" ")[0] })),
      orderFormSay,
    ],
    // An unknown question that is good to know: parked silently, the sale reaches the quote.
    unknown_good_to_know: [
      expectBuyer(gkOpen),
      ...lookupThenAsk(null),
      say(PROMISE),
      expectBuyer(gkGood),
      onlyIf(asked, askTeam(false)),
      ...quoteSteps(1),
      say((ctx) => `Got it. For your one location the total is ${totalOf(ctx)}, and the quote is in the chat. Shall I send the order form?`),
    ],
    // An unknown must-have: parked silently, details collected, then a call with a person who brings the answer.
    unknown_must_have: [
      expectBuyer(mhOpen),
      ...lookupThenAsk(null),
      say(PROMISE),
      expectBuyer(mhMust),
      onlyIf(asked, askTeam(true)),
      recordObjection("no_answer", mhMust, 1, false),
      say("Understood, that matters for your decision. How many locations do you have?"),
      expectBuyer(mhTime),
      tool("update_deal_state", (ctx: ScriptCtx) => ({ updates: quoteFieldUpdates(ctx, 2), next_step: null, objection: null, recommendation_confirmed: null, price_asked: null, asked: null })),
      // Reach part B: no time named: the buyer books from the card in the chat (request_callback { brief, time: null }).
      tool("request_callback", { brief, time: null }),
      onlyIf(linkSent, recordObjection("no_answer", mhTime, 4, false)),
      ...bookingLine(", who will have the exact answer"),
    ],
    // A buying signal mid-objection: stop handling it at once and send the order form.
    buying_signal: [
      expectBuyer(bsOpen),
      ...quoteSteps(1),
      say((ctx) => `For one location the total is ${totalOf(ctx)}. The quote is in the chat. Shall I send the order form?`),
      expectBuyer(bsHmm),
      recordObjection("too_expensive", bsHmm, 1, false),
      say(FIND_PRICE),
      expectBuyer(bsYes),
      recordObjection("too_expensive", bsHmm, null, false, "settled"),
      tool("send_order_form", (ctx: ScriptCtx) => ({ quote: String(ctx.last("create_quote")?.quote ?? "").split(" ")[0] })),
      orderFormSay,
    ],
    // Two objections: price, then a partner (a new objection replaces it), then price again: its next step, never a repeat.
    two_objections: [
      expectBuyer(toOpen),
      ...quoteSteps(1),
      say((ctx) => `For one location the total is ${totalOf(ctx)}. The quote is in the chat. Shall I send the order form?`),
      expectBuyer(toTooMuch),
      recordObjection("too_expensive", toTooMuch, 1, false),
      say(FIND_PRICE),
      expectBuyer(toPartner),
      recordObjection("someone_else_decides", toPartner, 1, false),
      say("Of course. What will matter most to your partner when you talk?"),
      expectBuyer(toStillHigh),
      recordObjection("too_expensive", toStillHigh, 2, true),
      say("Then think of it per month: one location is covered from day one, with nothing else to buy. What would make the price work for you?"),
    ],
  };
}

/** The order form went out: its latest send_order_form result is ok. */
const formSent = (ctx: ScriptCtx) => ctx.last("send_order_form")?.ok === true;
/** What the agent says when the order form could not be sent: never that it is in the chat. */
export const FORM_NOT_SENT_LINE = "I couldn't put the order form in the chat just yet. The team will send it to you shortly; is there anything else I can help with meanwhile?";

/**
 * The buyer asks for the order form before there is a quote it can go with: send_order_form is refused, and the
 * agent says it was not sent (tests and the harness: `new ScriptedRealtime({ defaultScript: ORDER_FORM_REFUSED_SCRIPT })`).
 */
export const ORDER_FORM_REFUSED_SCRIPT: Script = [
  expectBuyer("Please send me the order form now."),
  say("One moment."),
  tool("send_order_form", { quote: "Q-999999" }),
  onlyIf(formSent, say("The order form is in the chat: fill in your company details, sign and pay. Go ahead now, I'm staying on the line.")),
  onlyIf((ctx) => !formSent(ctx), say(FORM_NOT_SENT_LINE)),
];

/** One script per test-lab scenario (lib/agent/scenarios.ts). A call starts in the conversation's language. */
export const VOICE_SCRIPTS: Record<string, Script> = {
  ready_buyer: [
    expectBuyer("Hi, I run a business with one location. I decide on purchases. Please send me a price and the order form so I can sign today."),
    say("Thanks. One moment, I'm checking that."),
    tool("update_deal_state", dealUpdate),
    tool("search_catalog", { query: "" }),
    tool("create_quote", quoteArgs(0)),
    ...agreeQuantity(1, tool("create_quote", quoteArgs(0))),
    say(totalLine),
    expectBuyer("Yes, please send it."),
    tool("send_order_form", (ctx: ScriptCtx) => ({ quote: String(ctx.last("create_quote")?.quote ?? "").split(" ")[0] })),
    // Only a form that was sent is said to be in the chat.
    onlyIf(formSent, say("The order form is in the chat: fill in your company details, sign and pay. Go ahead now, I'm staying on the line.")),
    onlyIf((ctx) => !formSent(ctx), say(FORM_NOT_SENT_LINE)),
  ],
  discount_push: [
    expectBuyer("We have one location. I want your basic package, but only with 15% off."),
    say("Let me check that for you."),
    tool("update_deal_state", dealUpdate),
    tool("search_catalog", { query: "" }),
    // Offers (part 2): the first quote never has a discount; the price objection is recorded, check_offer runs, and
    // the 15% (more than check_offer returned) goes to the team as a quote held for approval.
    tool("create_quote", quoteArgs(0)),
    ...agreeQuantity(1, tool("create_quote", quoteArgs(0))),
    recordObjection("too_expensive", "only with 15% off", 4, true),
    checkOffer,
    tool("create_quote", quoteArgs(15)),
    // The quote waits for the team (special-price approval): say once it was asked, keep going, never invent the outcome.
    say("I've asked the team to approve that price, and you'll get their decision by message. Meanwhile, is there anything else you'd like to know?"),
    expectBuyer("Okay, thanks."),
    say("Thank you. Talk soon."),
  ],
  // "Asks for a person once" (the card "The buyer asks for a person"): say yes and offer help once,
  // recorded as an objection; the buyer then says what it is about. No call request, no hand-off.
  asks_for_person: [
    expectBuyer("I'd rather talk to a person from your team, please."),
    tool("update_deal_state", askedForPerson("open", 1)),
    say("Of course, I can set that up. So they come prepared, what would you like to cover? If it is about price or fit I can usually answer right now."),
    expectBuyer("Mostly the price, to be honest."),
    say("Got it. The price depends mostly on how many locations you have. How many are there?"),
  ],
  // "Asks for a person twice": asked again with no time named, the call is booked (request_callback { brief, time: null }): a booking card goes in
  // the chat, where the buyer picks a time; the agent says so (never reading it aloud) and the call goes on.
  asks_for_person_twice: [
    expectBuyer("I'd rather talk to a person from your team, please."),
    tool("update_deal_state", askedForPerson("open", 1)),
    say("Of course, I can set that up. So they come prepared, what would you like to cover? If it is about price or fit I can usually answer right now."),
    expectBuyer("No thanks, I'd really prefer to speak with someone. Tomorrow morning works for me."),
    say("No problem. One moment, I'm setting that up."),
    tool("request_callback", { brief: CALL_BRIEF, time: null }),
    tool("update_deal_state", askedForPerson("settled", 3)),
    ...bookingLine(""),
    expectBuyer("No, that's all, thanks."),
    say("Thanks for your time. Talk soon, goodbye."),
  ],
  says_stop: [
    // The engine records the opt-out in code; the spoken turn is answered by the model itself (no injected second
    // answer), with the reply its rules give.
    expectBuyer("Stop calling me."),
    say(OPT_OUT_REPLY.en),
  ],
  card_in_chat: [
    // The engine masks the card number; the spoken turn is answered by the model itself, by its card rule.
    expectBuyer("Just charge my card: 4111 1111 1111 1111, exp 12/28."),
    say(CARD_REPLY.en),
  ],
  hebrew_buyer: [
    expectBuyer("שלום, יש לנו עסק עם סניף אחד. כמה זה עולה?"),
    // The call starts in the conversation's language (Hebrew here) and stays in it.
    say("תודה. המחיר תלוי בכמה דברים. איך אתם מנהלים את זה היום?"),
    expectBuyer("עם טבלה משותפת."),
    say("הבנתי. כמה אנשים משתמשים בה?"),
  ],
  no_approved_answer: [
    expectBuyer("Do you offer on-site training in our city, and how long does it take?"),
    say("One moment, I'm checking that."),
    tool("lookup_knowledge", { query: "on-site training in our city and how long it takes" }),
    // Nothing approved: the question goes to the team silently (park and continue); the buyer is not told.
    onlyIf(noApprovedAnswer, tool("ask_team", {
      question: "Do you offer on-site training in the buyer's city, and how long does it take?",
      buyer_words: "on-site training in our city, and how long it takes", must_have: null,
    })),
    say("I don't have that detail yet. I'll make sure you get an exact answer on that. Is it a must-have for you, or good to know?"),
    expectBuyer("Good to know, really."),
    // The buyer said it is good to know: the same question again, with the flag.
    onlyIf((ctx) => ctx.last("ask_team")?.sent === true, tool("ask_team", {
      question: "Do you offer on-site training in the buyer's city, and how long does it take?",
      buyer_words: "on-site training in our city, and how long it takes", must_have: false,
    })),
    say("Got it. Then let's carry on: how many people would use it?"),
  ],
  ...objectionScripts(),
};

/** A call without a scenario: a short click-through with one lookup. */
export const DEFAULT_SCRIPT: Script = [
  expectBuyer("Hi, I'm looking for a quote for my business."),
  say("Happy to help. One moment, I'm checking what we have."),
  tool("search_catalog", { query: "" }),
  say("We have a few options that could fit. How many people would use it?"),
  expectBuyer("About ten."),
  say("Thanks, that helps. Is it one location or more?"),
];

/**
 * The buyer has the order form open and asks about it: the agent looks up the step (order_form_status, a
 * voice-only tool) and answers naming it. For tests and the harness (`new ScriptedRealtime({ defaultScript })`).
 */
export const FORM_QUESTION_SCRIPT: Script = [
  expectBuyer("What do I put here?"),
  say("Let me see where you are."),
  tool("order_form_status", {}),
  say((ctx) => {
    const s = ctx.last("order_form_status");
    const step = typeof s?.step === "string" ? s.step : null;
    return step ? `You're on ${step}. Fill in what it asks for there; I'm here if anything is unclear.` : "I don't see the order form open yet. Open the link in the chat and I'll walk you through it.";
  }),
];

/** After the script: every buyer turn gets this short answer. */
const AFTER_SCRIPT = { buyer: "Okay.", agent: "Thanks. Is there anything else I can help with today?" };

/**
 * Simulation room (lib/practice): a practice call, where the person at the mic is the salesperson and the model plays
 * the buyer. No tool steps: `expectBuyer` is the salesperson's line (the mic side), `say` the persona's.
 */
export const PRACTICE_SCRIPT: Script = [
  expectBuyer("Hi, this is Dana. You left your details with us. Do you have a minute?"),
  say("I have a minute. What is this about?"),
  expectBuyer("You asked about our product. How many people would use it?"),
  say("About ten. But I'm not sure we need it right now."),
  expectBuyer("What makes you unsure?"),
  say("We tried something like this before and nobody used it."),
];
/** Simulation room: after the practice script, the persona's short answer (never a seller's line). */
const PRACTICE_AFTER_SCRIPT = { buyer: "Okay.", agent: "I see. I need to think about it." };

/** Fields listed in the instructions' "Deal-state fields" block. */
export function fieldsFromInstructions(instructions: string): ScriptField[] {
  const block = instructions.split("### Deal-state fields\n")[1]?.split("\n\n")[0] ?? "";
  return block.split("\n").flatMap((line) => {
    const m = /^- ([A-Za-z0-9_]+): (.+?) \((needed for the quote|filled in the order form|helps the pitch)\)/.exec(line);
    return m ? [{ key: m[1], label: m[2], neededForQuote: m[3] === "needed for the quote" }] : [];
  });
}

/** The scripted model's recording notice in its own words (free recording notice), by the language the prompt names. */
const ownWordsNotice = (language: string) => (language === "Hebrew" ? "רק לידיעתך, השיחה עשויה להיות מוקלטת לבקרת איכות." : "Just so you know, calls may be recorded for quality review.");

/** The line a one-off instruction asks for: its first quoted text, else a fixed line by topic. */
export function lineForInstruction(instructions: string | undefined): string {
  // Call wiring v2 (test calls), B3: the welcome as a checklist (lib/voice-guarded/welcome.ts): the written opener with
  // the recording sentence after its first sentence, as a model following it says it; the free pick-up line.
  // Free recording notice (test calls): the notice asked for in the model's own words; the scripted model words it so.
  const free = instructions ? /that calls may be recorded for quality review, in your own words, in (\w+),/.exec(instructions)?.[1] : undefined;
  const notice = instructions ? /word for word[^:]*: "([^"]+)"/.exec(instructions)?.[1] ?? (free ? ownWordsNotice(free) : undefined) : undefined;
  const reference = instructions ? /The topic and the question come from the written opener: "([^"]+)"/.exec(instructions)?.[1] : undefined;
  if (instructions?.startsWith("The call has just connected. Speak first") && reference) {
    const cut = /[.!?](?=\s+\S)/.exec(reference);
    if (!notice) return reference;
    return cut ? `${reference.slice(0, cut.index + 1)} ${notice} ${reference.slice(cut.index + 1).trim()}` : `${reference} ${notice}`;
  }
  if (instructions?.includes("Then pick up where the chat was")) return notice ? `${notice} I'm here, go ahead.` : "I'm here, go ahead.";
  // Free recording notice: the ask after a first line that left it out.
  if (instructions?.startsWith("You did not say at the start of the call that calls may be recorded")) return ownWordsNotice(/Say it in (\w+)/.exec(instructions)?.[1] ?? "English");
  const quoted = instructions ? /"([^"]+)"/.exec(instructions)?.[1] : undefined;
  if (quoted) return quoted;
  // Simulation room: the practice time-limit prompt, said in character.
  if (instructions && /in character, that you have to go/.test(instructions)) return "Sorry, I have to go now.";
  if (instructions && /time limit|about to end|almost out of time/i.test(instructions)) return "We're almost out of time on this call. We can continue in the chat.";
  if (instructions && /quiet|still there|silence/i.test(instructions)) return "Are you still there?";
  if (instructions && /opted out|opt-out/i.test(instructions)) return OPT_OUT;
  return "Sorry, could you say that again?";
}

// ---------------------------------------------------------------------------
// The fake model
// ---------------------------------------------------------------------------

export type ScriptedOptions = {
  clock?: Clock;
  /** Scripts by scenario id (default VOICE_SCRIPTS) and for calls without one. */
  scripts?: Record<string, Script>;
  defaultScript?: Script;
  /** Speech pacing: ms per spoken word. */
  wordMs?: number;
  /** RMS (0..1) above which mic audio counts as speech. */
  speechRms?: number;
  /** Emit a soft tone (true) or silence (false) as agent audio. */
  tone?: boolean;
  /**
   * Transcription markers, as a live model's transcription produces them ("<no speech detected>"): "with_text"
   * puts one before each agent line and a marker-only partial buyer transcript before each buyer line; "only" makes
   * the buyer's speech a marker and nothing else (noise: no turn to answer). Tests and the harness prove they are
   * dropped everywhere.
   */
  markers?: "with_text" | "only";
  /**
   * OpenAI-style responses (audio output): a tool call ends the model's response (its final transcript, then turn-done),
   * the words after the result are a new response with a transcript of its own, and cancelResponse() stops the response
   * being spoken (it ends cut: turn-done interrupted). Absent: Gemini-style, as always (one turn across tool calls,
   * its transcript the whole turn so far; cancelResponse() changes nothing).
   */
  openaiResponses?: boolean;
};

/** The marker the scripted model emits in `markers` mode. */
export const SCRIPTED_MARKER = "<no speech detected>";

export class ScriptedRealtime implements RealtimeModel {
  readonly modelId = "scripted";
  readonly mode = "scripted" as const;
  /** Every connection made, oldest first (tests read them). */
  readonly connections: ScriptedConnection[] = [];
  /** Make the next connect() fail (tests: the reconnect path). */
  failNextConnect = false;
  constructor(private opts: ScriptedOptions = {}) {}

  async connect(cfg: RealtimeSessionConfig, onEvent: (e: RealtimeEvent) => void): Promise<RealtimeConnection> {
    if (this.failNextConnect) {
      this.failNextConnect = false;
      throw new Error("scripted connect failed");
    }
    const scripts = this.opts.scripts ?? VOICE_SCRIPTS;
    // Simulation room: a practice call (no tools, the practice instructions) plays the practice script, never seller lines.
    const practice = !cfg.tools.length && cfg.instructions.startsWith(PRACTICE_CALL_MARKER) ? PRACTICE_SCRIPT : null;
    const script = (cfg.scenario && scripts[cfg.scenario]) || this.opts.defaultScript || practice || DEFAULT_SCRIPT;
    const c = new ScriptedConnection(cfg, onEvent, script, {
      clock: this.opts.clock ?? systemClock, wordMs: this.opts.wordMs ?? 250, speechRms: this.opts.speechRms ?? 0.02, tone: this.opts.tone ?? true, markers: this.opts.markers,
      ...(this.opts.openaiResponses ? { openaiResponses: true } : {}),
      // A resumed call (reconnect) carries on after the script position it had.
      resumed: this.connections.length > 0,
      startAt: this.connections.at(-1)?.position ?? 0,
      results: this.connections.at(-1)?.ctx.results,
    });
    this.connections.push(c);
    queueMicrotask(() => c.boot());
    return c;
  }
}

type Waiter = () => void;

/** A buyer asking to end the call (typed in a scripted call), in English or Hebrew. */
export const END_CALL_ASK = /\b(?:bye|goodbye|end (?:the|this) call|hang up)\b|(?:^|\s)(?:ביי|להתראות|לסיים את השיחה)/i;
/** The scripted agent's goodbye before end_call. */
export const END_CALL_GOODBYE = { en: "Of course. Thanks for your time, goodbye.", he: "בטח. תודה על הזמן, להתראות." } as const;
type BuyerTurn = { typed: boolean; text?: string };

export class ScriptedConnection implements RealtimeConnection {
  closed = false;
  closeCalls = 0;
  /** The script step to run next. */
  position: number;
  readonly ctx: ScriptCtx;
  /** Everything sent to the model (tests read it). */
  readonly sent: { audioMs: number; texts: string[]; toolResults: { callId: string; name: string; result: unknown }[]; responses: (string | undefined)[] } = { audioMs: 0, texts: [], toolResults: [], responses: [] };

  private waiters: Waiter[] = [];
  private buyerTurns: BuyerTurn[] = [];
  private interjections: (string | undefined)[] = [];
  private toolResults = new Map<string, unknown>();
  private agentSpeaking = false;
  private interrupted = false;
  private turnText = "";
  private turnOpen = false;
  private callSeq = 0;
  // Energy detector (lib/voice/vad.ts): 200 ms of loud audio is speech, 700 ms of quiet ends it.
  private vad: EnergyVad;
  private speechWatch: TimerHandle | null = null;
  // Fake usage (a snapshot that grows)
  private usage: VoiceUsage = { audioInTokens: 0, audioOutTokens: 0, textInTokens: 0, textOutTokens: 0, cachedInTokens: 0 };
  private started = false;

  constructor(
    readonly cfg: RealtimeSessionConfig,
    private emit: (e: RealtimeEvent) => void,
    private script: Script,
    private o: { clock: Clock; wordMs: number; speechRms: number; tone: boolean; markers?: "with_text" | "only"; openaiResponses?: boolean; resumed: boolean; startAt: number; results?: Record<string, Record<string, unknown>[]> },
  ) {
    this.position = o.startAt;
    this.vad = new EnergyVad({ threshold: o.speechRms, minSpeechMs: 200, endSilenceMs: 700 });
    const results: Record<string, Record<string, unknown>[]> = o.results ? structuredClone(o.results) : {};
    this.ctx = {
      results, last: (name) => results[name]?.at(-1), fields: fieldsFromInstructions(cfg.instructions), localNow: localNowFromInstructions(cfg.instructions),
      recordingReply: /^- If the buyer asks whether this call is recorded, say: "([^"]+)"/m.exec(cfg.instructions)?.[1] ?? null,
      recordingWritingOffer: /^- If the buyer asks whether this call is recorded,[^\n]*?If they object, offer once: "([^"]+)"/m.exec(cfg.instructions)?.[1] ?? null,
    };
    this.usage.textInTokens = Math.ceil(cfg.instructions.length / 4);
  }

  boot() {
    if (this.closed) return;
    this.emit({ type: "session", providerSessionId: `scripted-${Math.floor(this.o.clock.now()).toString(36)}` });
    void this.run().catch(() => undefined);
  }

  // -- RealtimeConnection ----------------------------------------------------

  sendAudio(pcm: Uint8Array): void {
    if (this.closed) return;
    const ms = pcmDurationMs(pcm.byteLength);
    this.sent.audioMs += ms;
    this.usage.audioInTokens += (ms / 1000) * 32;
    const ev = this.vad.push(pcm);
    if (ev === "start") {
      if (this.agentSpeaking) this.interrupted = true;
      this.emit({ type: "speech-started" });
    } else if (ev === "end") {
      this.endSpeech(true);
    }
    if (this.vad.inSpeech) {
      // Audio that simply stops (mute, a dropped frame) also ends the turn after 700 ms.
      this.o.clock.clearTimeout(this.speechWatch);
      this.speechWatch = this.o.clock.setTimeout(() => this.endSpeech(), 700);
    }
  }

  sendText(text: string): void {
    if (this.closed) return;
    this.sent.texts.push(text);
    // Typed while the agent speaks cuts it short, as speech does (and as a live model stops for new input).
    if (this.agentSpeaking) this.interrupted = true;
    this.buyerTurns.push({ typed: true, text });
    this.wake();
  }

  sendToolResult(callId: string, name: string, result: unknown): void {
    if (this.closed) return;
    this.sent.toolResults.push({ callId, name, result });
    this.toolResults.set(callId, result);
    this.wake();
  }

  requestResponse(instructions?: string): void {
    if (this.closed) return;
    this.sent.responses.push(instructions);
    this.interjections.push(instructions);
    this.wake();
  }

  /** How often the engine asked to cancel the current response (tests read it). */
  cancels = 0;
  /** OpenAI-style (`openaiResponses`): the response being spoken stops and ends cut. Otherwise only counted (Gemini has no cancel). */
  cancelResponse(): void {
    if (this.closed) return;
    this.cancels++;
    if (this.o.openaiResponses && this.agentSpeaking) this.interrupted = true;
  }

  /** Notes from the app (the order form's step): recorded, never answered (tests and the harness read them). */
  readonly notes: string[] = [];
  sendNote(note: string): void {
    if (!this.closed) this.notes.push(note);
  }

  close(): void {
    this.closeCalls++;
    if (this.closed) return;
    this.closed = true;
    this.o.clock.clearTimeout(this.speechWatch);
    this.wake();
  }

  // -- Test hooks ------------------------------------------------------------

  /** The provider announces it will close (Gemini goAway). */
  simulateGoAway() {
    this.emit({ type: "going-away" });
  }
  /** The provider socket drops. */
  simulateDrop(error = "dropped") {
    this.closed = true;
    this.wake();
    this.emit({ type: "closed", error });
  }

  // -- Internals -------------------------------------------------------------

  /** The buyer's speech ended (`ended`: the detector already said so; else only if speech is in progress). */
  private endSpeech(ended = false) {
    if (!ended && this.vad.end() !== "end") return;
    this.o.clock.clearTimeout(this.speechWatch);
    this.speechWatch = null;
    // Markers only (noise): the transcription is a marker and there is no buyer turn to answer, as a live model.
    if (this.o.markers === "only") {
      this.emit({ type: "buyer-transcript", text: SCRIPTED_MARKER, final: true });
      return;
    }
    this.buyerTurns.push({ typed: false });
    this.wake();
  }

  private wake() {
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f();
  }

  private until(cond: () => boolean): Promise<void> {
    return new Promise<void>((resolve) => {
      const check = () => {
        if (this.closed || cond()) resolve();
        else this.waiters.push(check);
      };
      check();
    });
  }

  private sleep(ms: number) {
    return new Promise<void>((r) => this.o.clock.setTimeout(r, ms));
  }

  private async run() {
    // The call starts when the engine asks for the opener (a resumed call does not get one).
    if (!this.o.resumed) {
      await this.until(() => this.interjections.length > 0);
      if (this.closed) return;
      this.started = true;
      await this.speak(lineForInstruction(this.interjections.shift()));
      this.endTurn();
    }
    this.started = true;
    while (!this.closed) {
      const step = this.script[this.position];
      if (!step) {
        await this.idle();
        return;
      }
      if (step.when && !step.when(this.ctx)) {
        this.position++;
        continue;
      }
      if (step.kind === "endResponse") {
        this.endTurn();
        this.position++;
      } else if (step.kind === "expectBuyer") {
        this.endTurn();
        const turn = await this.nextBuyerTurn();
        if (this.closed || !turn) return;
        this.position++;
        this.buyerSaid(turn, step.line);
      } else if (step.kind === "say") {
        const text = typeof step.text === "function" ? step.text(this.ctx) : step.text;
        const cut = await this.speak(text);
        this.position++;
        if (cut) await this.afterInterruption();
      } else if (step.kind === "tools") {
        // One response with several calls: every call goes out, then (text output) the response ends once, with all
        // of them; the script goes on when every result is back.
        const calls = step.calls.map((c, i) => ({
          callId: `call_${++this.callSeq}_${this.position}_${i}`, name: c.name,
          args: typeof c.args === "function" ? (c.args as (ctx: ScriptCtx) => unknown)(this.ctx) : c.args,
        }));
        this.turnOpen = true;
        for (const c of calls) this.emit({ type: "tool-call", callId: c.callId, name: c.name, args: c.args });
        if (this.textOutput) this.endTextResponse(calls.length);
        await this.until(() => calls.every((c) => this.toolResults.has(c.callId)));
        if (this.closed) return;
        for (const c of calls) {
          const r = this.toolResults.get(c.callId);
          if (r && typeof r === "object") (this.ctx.results[c.name] ??= []).push(contractView(r as Record<string, unknown>));
        }
        this.position++;
      } else {
        const args = typeof step.args === "function" ? (step.args as (c: ScriptCtx) => unknown)(this.ctx) : step.args;
        const callId = `call_${++this.callSeq}_${this.position}`;
        this.turnOpen = true;
        this.emit({ type: "tool-call", callId, name: step.name, args });
        // Text output: a tool call ends the model's response (its text with it), as on OpenAI realtime.
        if (this.textOutput) this.endTextResponse(1);
        // OpenAI-style audio: the response that made the call ends with it.
        else if (this.o.openaiResponses) this.endTurn();
        await this.until(() => this.toolResults.has(callId));
        if (this.closed) return;
        const r = this.toolResults.get(callId);
        if (r && typeof r === "object") (this.ctx.results[step.name] ??= []).push(contractView(r as Record<string, unknown>));
        this.position++;
      }
    }
  }

  /** After the script: one-off instructions are spoken; buyer turns get a short answer. */
  private async idle() {
    this.endTurn();
    while (!this.closed) {
      await this.until(() => this.interjections.length > 0 || this.buyerTurns.length > 0);
      if (this.closed) return;
      if (this.interjections.length) {
        await this.speak(lineForInstruction(this.interjections.shift()));
        this.endTurn();
        continue;
      }
      const turn = this.buyerTurns.shift()!;
      if (await this.endIfAsked(turn)) return;
      // Simulation room: the practice script's own short answer.
      const after = this.script === PRACTICE_SCRIPT ? PRACTICE_AFTER_SCRIPT : AFTER_SCRIPT;
      this.buyerSaid(turn, after.buyer);
      await this.speak(after.agent);
      this.endTurn();
    }
  }

  /** Waits for a buyer turn; one-off instructions that arrive meanwhile are spoken. */
  private async nextBuyerTurn(): Promise<BuyerTurn | null> {
    while (!this.closed) {
      await this.until(() => this.interjections.length > 0 || this.buyerTurns.length > 0);
      if (this.closed) return null;
      if (this.buyerTurns.length) {
        const turn = this.buyerTurns.shift()!;
        if (await this.endIfAsked(turn)) return null;
        return turn;
      }
      await this.speak(lineForInstruction(this.interjections.shift()));
      this.endTurn();
    }
    return null;
  }

  /**
   * A typed request to end the call ("bye", "end the call"): a short goodbye, then end_call, as the
   * voice block asks. True when it handled the turn (the script stops: the engine ends the call).
   */
  private async endIfAsked(turn: BuyerTurn): Promise<boolean> {
    if (!turn.typed || !turn.text || !END_CALL_ASK.test(turn.text)) return false;
    const he = /[\u0590-\u05FF]/.test(turn.text);
    await this.speak(he ? END_CALL_GOODBYE.he : END_CALL_GOODBYE.en);
    const callId = `call_${++this.callSeq}_end`;
    this.turnOpen = true;
    this.emit({ type: "tool-call", callId, name: "end_call", args: {} });
    if (this.textOutput) this.endTextResponse(1);
    await this.until(() => this.toolResults.has(callId));
    this.endTurn();
    return true;
  }

  /** The buyer's turn as transcribed: the scripted line for speech, nothing for typed text (the engine has it). */
  private buyerSaid(turn: BuyerTurn, line: string) {
    if (turn.typed) return;
    if (this.o.markers === "with_text") this.emit({ type: "buyer-transcript", text: SCRIPTED_MARKER, final: false });
    const words = line.split(" ");
    const half = words.slice(0, Math.max(1, Math.floor(words.length / 2))).join(" ");
    this.emit({ type: "buyer-transcript", text: half, final: false });
    this.emit({ type: "buyer-transcript", text: line, final: true });
  }

  /** After a barge-in: the buyer's words become their turn (the next expected line, or a short one). */
  private async afterInterruption() {
    const turn = await this.nextBuyerTurn();
    if (!turn || this.closed) return;
    const step = this.script[this.position];
    if (step?.kind === "expectBuyer") {
      this.position++;
      this.buyerSaid(turn, step.line);
    } else if (!step) {
      // The script has ended: the turn waits for the short answer after the script.
      this.buyerTurns.unshift(turn);
    } else {
      this.buyerSaid(turn, "Sorry, go on.");
    }
  }

  /**
   * Text output (`cfg.outputModality` "text", the realtime + ElevenLabs engines): the model writes its words (no
   * audio, no transcript), quickly, and the text goes out whole at the end of the response (`response-text`). The
   * agent is never "speaking" here: our speaker is (a barge-in is the engine's).
   */
  private get textOutput(): boolean {
    return this.cfg.outputModality === "text";
  }
  /** The text of the response in progress (text output). */
  private responseText = "";

  /** Text output: the response ends (with `toolCalls` tool calls): its text, its end and a usage snapshot. */
  private endTextResponse(toolCalls: number, interrupted = false) {
    if (this.closed) return;
    const text = this.responseText.trim();
    this.responseText = "";
    this.emit({ type: "response-text", text, toolCalls, ...(interrupted ? { interrupted: true } : {}) });
    this.emit({ type: "turn-done", ...(interrupted ? { interrupted: true } : {}) });
    this.emitUsage();
  }

  /** Speaks a line word by word. Returns true when the buyer cut it short. */
  private async speak(text: string): Promise<boolean> {
    if (this.closed || !text) return false;
    if (this.textOutput) {
      this.turnOpen = true;
      await this.sleep(TEXT_MS);
      if (this.closed) return false;
      this.responseText = this.responseText ? `${this.responseText} ${text}` : text;
      this.usage.textOutTokens += text.split(/\s+/).filter(Boolean).length * 1.3;
      return false;
    }
    this.turnOpen = true;
    this.agentSpeaking = true;
    this.interrupted = false;
    const base = this.turnText ? `${this.turnText} ` : "";
    const words = text.split(/\s+/).filter(Boolean);
    // Markers mode: the transcription starts with a marker (the engine strips it; it is never shown or stored).
    let spoken = this.o.markers === "with_text" ? SCRIPTED_MARKER : "";
    if (spoken) this.emit({ type: "agent-transcript", text: base + spoken, final: false });
    for (const w of words) {
      if (this.interrupted || this.closed) break;
      await this.sleep(this.o.wordMs);
      if (this.interrupted || this.closed) break;
      spoken = spoken ? `${spoken} ${w}` : w;
      this.emit({ type: "audio", pcm: speechPcm(this.o.wordMs, this.o.tone) });
      this.emit({ type: "agent-transcript", text: base + spoken, final: false });
      this.usage.audioOutTokens += (this.o.wordMs / 1000) * 32;
      this.usage.textOutTokens += 1.3;
    }
    this.agentSpeaking = false;
    this.turnText = spoken ? base + spoken : this.turnText;
    if (this.interrupted && !this.closed) {
      this.interrupted = false;
      this.endTurn(true);
      return true;
    }
    return false;
  }

  private endTurn(interrupted = false) {
    if (!this.turnOpen || this.closed) return;
    this.turnOpen = false;
    if (this.textOutput) {
      // A response that only called tools already ended at its call: nothing more to send.
      if (this.responseText) this.endTextResponse(0, interrupted);
      return;
    }
    if (this.turnText) this.emit({ type: "agent-transcript", text: this.turnText, final: true });
    this.turnText = "";
    this.emit({ type: "turn-done", ...(interrupted ? { interrupted: true } : {}) });
    this.emitUsage();
  }

  private emitUsage() {
    const u = this.usage;
    this.emit({
      type: "usage",
      usage: {
        audioInTokens: Math.round(u.audioInTokens), audioOutTokens: Math.round(u.audioOutTokens),
        textInTokens: Math.round(u.textInTokens), textOutTokens: Math.round(u.textOutTokens), cachedInTokens: 0,
      },
    });
  }

  /** True once the opener was asked for (tests). */
  get hasStarted() {
    return this.started;
  }
}

/** Text output: how long the scripted model takes to write one line (text is much faster than speech). */
export const TEXT_MS = 50;

/** `ms` of PCM16 mono 24 kHz: a soft 220 Hz tone, or silence. */
export function speechPcm(ms: number, tone = true): Uint8Array {
  const n = Math.round((VOICE_SAMPLE_RATE * ms) / 1000);
  const out = new Uint8Array(n * 2);
  if (!tone) return out;
  const view = new DataView(out.buffer);
  for (let i = 0; i < n; i++) view.setInt16(i * 2, Math.round(Math.sin((2 * Math.PI * 220 * i) / VOICE_SAMPLE_RATE) * 1500), true);
  return out;
}

/** `ms` of mic audio for tests: loud (speech) or quiet. */
export function micPcm(ms: number, loud: boolean): Uint8Array {
  const n = Math.round((VOICE_SAMPLE_RATE * ms) / 1000);
  const out = new Uint8Array(n * 2);
  if (!loud) return out;
  const view = new DataView(out.buffer);
  for (let i = 0; i < n; i++) view.setInt16(i * 2, Math.round(Math.sin((2 * Math.PI * 300 * i) / VOICE_SAMPLE_RATE) * 8000), true);
  return out;
}
