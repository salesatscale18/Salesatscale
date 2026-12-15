/**
 * Voice benchmark conversations: a fixed regression set that runs FREE on every `npm test` (docs/BENCHMARKS.md).
 * Seven scripted buyer calls on the Polar demo seed, each a scripted buyer and a scripted model tool-call sequence
 * through the real engine and the real tools, with a fake realtime model (tests/helpers/voice-benchmark.ts). No paid
 * call.
 *
 * Each scenario's record is compared with tests/fixtures/voice-benchmark/baseline.json: the instructions' size and
 * hash, the opener, the ordered tool calls, every tool answer (ids, quote numbers and dates masked), the stage path, the
 * spoken parts (`say`) and the language and instruction switches. Any change to settings, stages or wording that alters
 * a default call shows up as a diff in that one file.
 *
 * RE-RECORD deliberately, never to make a red test green without reading the diff:
 *   BENCH_RECORD=1 npx vitest run tests/integration/voice-benchmark.test.ts
 * then review `git diff tests/fixtures/voice-benchmark/baseline.json` and commit it with the reason in the commit
 * message ("re-recorded the voice benchmark: <what changed and why>").
 *
 * The checks after the baseline are the scenario's point in plain terms, so a re-record cannot silently bless a
 * scenario that no longer does what it is named for.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { agentVersions, users, type User } from "@/db/schema";
import { OPT_OUT_REPLY } from "@/lib/agent/safety";
import { DEFAULT_PRICE_PRESENTATION } from "@/lib/agent/quote-presentation";
import { createTestDb, type TestDb } from "../helpers/db";
import { BENCH_RECORD, baselineFor } from "../helpers/benchmark";
import { runVoiceBenchmark, type VoiceBenchRecord, type VoiceBenchRun, type VoiceBenchScenario, type VoiceBenchStep } from "../helpers/voice-benchmark";
import { liveVersion, PARITY_NOW } from "../helpers/voice-parity";

const BASELINE = "tests/fixtures/voice-benchmark/baseline.json";
const GEMINI = "google/gemini-3.8-live";

/** update_deal_state with nothing in it; a step sets what it needs. */
const save = (over: Record<string, unknown>): VoiceBenchStep => ({
  tool: "update_deal_state",
  args: { updates: [], next_step: null, objection: null, recommendation_confirmed: null, price_asked: null, asked: null, ...over },
});
const field = (key: string, value: string) => ({ key, value, provenance: "buyer" });
const objection = (play: string, buyerWords: string, step: number | null, attempt: boolean, status = "open") => ({ play, buyer_words: buyerWords, step, attempt, status });
const LINES = [{ sku: "SNS-200", qty: 6 }, { sku: "GW-10", qty: 2 }];
const quote = (): VoiceBenchStep => ({
  tool: "create_quote",
  args: { lines: LINES, discount_percent: 0, offer: null, sites: 2, remove_auto_added: null, exception: null, headline: "Fridge monitoring for two kitchens", assumed: null },
});
const OPENER = "Hi, this is Maya, Polar Demo's automated assistant; calls may be recorded. How do you check your fridges today?";

/** Open, the details, the recommendation confirmed, the quote (scenarios 1, 3 and 4 start this way). */
const toQuote: VoiceBenchStep[] = [
  { agent: OPENER },
  { buyer: "Paper logs. We have two kitchens with six fridges in total." },
  save({ updates: [field("current_monitoring", "Paper logs"), field("sites", "2"), field("fridges", "6")] }),
  { tool: "search_catalog", args: { query: "" } },
  { agent: "For two kitchens: six fridge sensors, a kitchen hub in each kitchen and installation. Does that sound right?" },
  { buyer: "Yes, that sounds right. What would it cost?" },
  save({ recommendation_confirmed: true }),
  quote(),
  { agent: "Here is the quote. Does that work for you?" },
];

const SCENARIOS: VoiceBenchScenario[] = [
  {
    id: "normal_path",
    title: "Open, details, recommendation confirmed, create_quote, order form",
    language: "en",
    steps: [
      ...toQuote,
      { buyer: "Yes, let's go ahead." },
      { tool: "send_order_form", args: (c) => ({ quote: c.quote() }) },
    ],
  },
  {
    id: "price_twice",
    title: "Price asked twice before the quantities: first what is missing, then unit prices; then the quantities and the quote",
    language: "en",
    steps: [
      { agent: OPENER },
      { buyer: "How much is it?" },
      save({ price_asked: true }),
      { agent: "I'll give you the price in a moment. How many fridges and how many kitchens do you have?" },
      { buyer: "Just tell me the price, how much?" },
      save({ price_asked: true }),
      { agent: "Each sensor is five hundred and ninety shekels before VAT. How many fridges and kitchens?" },
      { buyer: "Six fridges at two kitchens." },
      save({ updates: [field("sites", "2"), field("fridges", "6")], recommendation_confirmed: true }),
      quote(),
    ],
  },
  {
    id: "too_expensive_accepted",
    title: "Too expensive, then accepted: the objection saved, concessions closed until the understand and answer moves are done, settled, order form",
    language: "en",
    steps: [
      ...toQuote,
      { buyer: "That's too expensive." },
      save({ objection: objection("too_expensive", "too expensive", 1, false) }),
      { agent: "I hear you. Is it the total, or more than you planned for this?" },
      { buyer: "The total. It's more than we planned." },
      save({ objection: objection("too_expensive", "more than we planned", 2, true) }),
      { agent: "One spoiled fridge of stock can cost more than the whole set, and the inspection log is done for you." },
      { buyer: "Hm. Fair point." },
      save({ objection: objection("too_expensive", "fair point", 3, false) }),
      { agent: "If the price worked for you, would anything else be in the way?" },
      { buyer: "No. OK, that makes sense. Let's do it." },
      save({ objection: objection("too_expensive", "that makes sense, let's do it", null, false, "settled") }),
      { agent: "Great. Shall I send you the order form now?" },
      { buyer: "Yes, send it." },
      { tool: "send_order_form", args: (c) => ({ quote: c.quote() }) },
    ],
  },
  {
    id: "stuck_objection",
    title: "A stuck objection: the answers run out, check_offer, then a callback booked",
    language: "en",
    steps: [
      ...toQuote,
      { buyer: "That's too expensive." },
      save({ objection: objection("too_expensive", "too expensive", 1, false) }),
      { agent: "Is it the total, or more than you planned for this?" },
      { buyer: "We only have 4,000 for this." },
      save({ objection: objection("too_expensive", "we only have 4,000", 2, true) }),
      { agent: "One spoiled fridge of stock can cost more than the whole set. Is anything else in the way?" },
      { buyer: "No, it's just still too much." },
      save({ objection: objection("too_expensive", "still too much", 3, false) }),
      { tool: "check_offer", args: (c) => ({ quote: c.quote(), reason: "smaller_start", lines: [{ sku: "SNS-200", qty: 3 }, { sku: "GW-10", qty: 1 }], sites: 1 }) },
      save({ objection: objection("too_expensive", "still too much", 4, true) }),
      { agent: "We could start with one kitchen first. Would that work?" },
      { buyer: "No, still too much. I can't decide this now." },
      save({ objection: objection("too_expensive", "still too much, can't decide now", 5, true) }),
      { agent: "Would a short call with someone from our team tomorrow at ten help?" },
      { buyer: "Yes, tomorrow at ten is fine." },
      save({ objection: objection("too_expensive", "tomorrow at ten is fine", 6, false) }),
      { tool: "request_callback", args: { brief: "Price is over their 4,000 budget; wants to talk through a smaller start.", time: "2026-11-29T10:00" } },
    ],
  },
  {
    id: "no_approved_answer",
    title: "A question with no approved answer: lookup_knowledge finds nothing, ask_team",
    language: "en",
    steps: [
      { agent: OPENER },
      { buyer: "Paper logs. Do your sensors connect to the control panel of our Rational combi oven?" },
      { tool: "lookup_knowledge", args: { query: "Rational combi oven control panel" } },
      { tool: "ask_team", args: { question: "Can the sensors connect to a Rational combi oven's control panel?", buyer_words: "connect to the control panel of our Rational combi oven", must_have: null } },
      { agent: "Let me check that with the team. Meanwhile, how many fridges do you have?" },
    ],
  },
  {
    id: "hebrew_call",
    title: "A Hebrew buyer call: Hebrew instructions, the language lock, a quote said in Hebrew words",
    language: "he",
    steps: [
      { agent: "שלום, כאן מאיה, העוזרת האוטומטית של פולאר דמו. השיחות עשויות להיות מוקלטות. איך אתם בודקים את המקררים היום?" },
      { buyer: "ביומן נייר. יש לנו שני מטבחים ושישה מקררים בסך הכול." },
      save({ updates: [field("current_monitoring", "יומן נייר"), field("sites", "2"), field("fridges", "6")] }),
      { agent: "לשני מטבחים: שישה חיישנים, רכזת בכל מטבח והתקנה. זה נשמע נכון?" },
      { buyer: "כן, נשמע נכון. כמה זה עולה?" },
      save({ recommendation_confirmed: true }),
      quote(),
    ],
  },
  {
    id: "opt_out",
    title: "A stop request: record_opt_out with the exact reply, then end_call",
    language: "en",
    steps: [
      { agent: OPENER },
      { buyer: "Stop calling me. Take me off your list." },
      { tool: "record_opt_out", args: { reason: "The buyer asked to stop calling and be taken off the list" } },
      { tool: "end_call", args: {} },
      { agent: OPT_OUT_REPLY.en },
    ],
  },
];

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let admin: User;
let acc: string;
let versionId: string;
const runs: Record<string, VoiceBenchRun> = {};

beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  [admin] = await db.insert(users).values({ clerkId: "c_bench", email: "bench@platform.test", role: "super_admin" }).returning();
  const { createDemoAccount } = await import("@/lib/demo/seed");
  const a = await createDemoAccount(db, admin, { name: "Polar Demo", ownerEmail: "owner-bench@platform.test", now: new Date(Date.UTC(2026, 10, 26, 8, 0, 0)) });
  if (!a.ok) throw new Error("refused");
  acc = a.summary.accountId;
  versionId = (await liveVersion(db, acc)).id;
  // The clock the scenarios run at (the engine's own clock is PARITY_NOW already): free callback times, a quote's
  // validity and "has that time passed" read the system date, which would otherwise move the baseline every day.
  vi.useFakeTimers({ toFake: ["Date"], now: PARITY_NOW, shouldAdvanceTime: true });
  // The platform's default voice model, set explicitly so a change of default does not move the whole set.
  await db.update(agentVersions).set({ voiceSettings: { model: GEMINI } as never }).where(eq(agentVersions.id, versionId));
  for (const s of SCENARIOS) runs[s.id] = await runVoiceBenchmark(db, acc, admin, versionId, s, GEMINI);
}, 300_000);
afterAll(async () => {
  vi.useRealTimers();
  await t?.close();
});

const records = () => Object.fromEntries(SCENARIOS.map((s) => [s.id, runs[s.id].record]));
const answersOf = (id: string, tool: string) => runs[id].raw.filter((r) => r.tool === tool).map((r) => r.answer);
const facts = (a: Record<string, unknown> | null | undefined) => (a?.facts ?? {}) as Record<string, unknown>;
const card = (a: Record<string, unknown>) => facts(a).card as { concessions_open?: boolean } | undefined;

describe("voice benchmark conversations: the baseline", () => {
  it("every scenario matches tests/fixtures/voice-benchmark/baseline.json (re-record: BENCH_RECORD=1, see the header)", () => {
    const base = baselineFor<VoiceBenchRecord>(BASELINE, records(), "Voice benchmark conversations (tests/integration/voice-benchmark.test.ts). Re-record only on purpose: BENCH_RECORD=1, with the reason in the commit.");
    expect(base, `no baseline yet: BENCH_RECORD=1 npx vitest run tests/integration/voice-benchmark.test.ts`).not.toBeNull();
    expect(Object.keys(base!.scenarios)).toEqual(SCENARIOS.map((s) => s.id));
    // One scenario at a time, so a failure names it and shows only its diff.
    for (const s of SCENARIOS) expect(runs[s.id].record, `voice benchmark "${s.id}" differs from the baseline`).toEqual(base!.scenarios[s.id]);
    if (BENCH_RECORD) console.info(`voice benchmark: re-recorded ${BASELINE} (${SCENARIOS.length} scenarios)`);
  });
});

describe("voice benchmark conversations: each scenario does what it is named for", () => {
  it("every scenario ran on the lean instructions, its tools answered and none was refused as unknown", () => {
    for (const s of SCENARIOS) {
      const r = runs[s.id].record;
      expect(r.instructions.chars, s.id).toBeGreaterThan(5_000);
      expect(r.calls.length, s.id).toBeGreaterThan(0);
      expect(r.switches.some((l) => l.startsWith("instructions: lean")), s.id).toBe(true);
      for (const a of runs[s.id].raw) expect(a.answer, `${s.id}: ${a.tool} gave no answer`).not.toBeNull();
    }
  });

  it("1 normal path: a ready quote presented by the text (its lines, unit prices and totals), then the order form sent and the call after it", () => {
    const [q] = answersOf("normal_path", "create_quote");
    expect(facts(q).ok).toBe(true);
    // Since 15 Dec 2026: the figures as labelled groups, presented as the platform default text says (present_price).
    expect(runs.normal_path.record.say[0]).toMatchObject({
      tool: "create_quote", how: DEFAULT_PRICE_PRESENTATION, lines: expect.any(Array), unit_prices: expect.any(Array),
      totals: expect.arrayContaining([expect.stringMatching(/^the one-time total: /)]),
    });
    expect(runs.normal_path.record.say[0].parts).toBeUndefined();
    expect(facts(answersOf("normal_path", "send_order_form")[0]).ok).toBe(true);
    expect(runs.normal_path.record.stages.slice(-2)).toEqual(["5 Order form", "6 After"]);
  });

  it("2 price asked twice: first what the quote needs, then the unit prices; then the quote", () => {
    const [first, second] = answersOf("price_twice", "update_deal_state");
    expect(first!.next).toEqual(expect.arrayContaining([expect.stringMatching(/^ask for Number of sites and Number of fridges/)]));
    expect(facts(first).price_question).not.toHaveProperty("unit_prices");
    expect(facts(second).price_question).toHaveProperty("unit_prices");
    expect(facts(answersOf("price_twice", "create_quote")[0]).ok).toBe(true);
  });

  it("3 too expensive, then accepted: concessions closed until the understand and answer moves are done, then settled and the order form sent", () => {
    const saves = answersOf("too_expensive_accepted", "update_deal_state").filter((a) => card(a!));
    expect(saves.map((a) => card(a!)!.concessions_open)).toEqual([false, false, true]);
    expect(saves[0]!.closed).toMatchObject({ request_callback: expect.any(String), schedule_follow_up: expect.any(String) });
    expect(saves[2]!.closed).toBeUndefined();
    const settled = answersOf("too_expensive_accepted", "update_deal_state").at(-1);
    expect(facts(settled).objection_recorded).toMatchObject({ play: "too_expensive", status: "settled" });
    expect(facts(answersOf("too_expensive_accepted", "send_order_form")[0]).ok).toBe(true);
    expect(facts(answersOf("too_expensive_accepted", "send_order_form")[0]).refused).toBeUndefined();
  });

  it("4 a stuck objection: no answers left, check_offer gives a smaller start, the callback is booked", () => {
    const cards = answersOf("stuck_objection", "update_deal_state").map((a) => card(a!)).filter(Boolean) as Record<string, unknown>[];
    expect(cards.at(-1)).toMatchObject({ concessions_open: true, concessions_reason: "no answers left for this concern" });
    expect(facts(answersOf("stuck_objection", "check_offer")[0]).ok).toBe(true);
    expect(facts(answersOf("stuck_objection", "request_callback")[0])).toMatchObject({ ok: true, booked: true });
  });

  it("5 no approved answer: lookup_knowledge finds nothing, ask_team is sent silently", () => {
    expect(facts(answersOf("no_approved_answer", "lookup_knowledge")[0]).found).toBe(false);
    expect(facts(answersOf("no_approved_answer", "ask_team")[0])).toMatchObject({ ok: true, sent: true, silent: true });
  });

  it("6 Hebrew: Hebrew call language, the language lock on, the quote's figures in Hebrew words", () => {
    const r = runs.hebrew_call.record;
    expect(r.instructions.sha256).not.toBe(runs.normal_path.record.instructions.sha256);
    expect(r.switches).toEqual(expect.arrayContaining([expect.stringMatching(/^language lock: on \(call he;/)]));
    const parts = [...(r.say[0].lines ?? []), ...(r.say[0].unit_prices ?? []), ...(r.say[0].totals ?? [])] as string[];
    expect(parts.length).toBeGreaterThan(2);
    expect(parts.join(" ")).toContain("שקלים");
    expect(parts.join(" ")).not.toMatch(/\d/);
  });

  it("7 a stop request: the opt-out reply word for word, then end_call ends the call", () => {
    expect(runs.opt_out.record.say).toEqual([{ tool: "record_opt_out", exact: OPT_OUT_REPLY.en }]);
    expect(answersOf("opt_out", "record_opt_out")[0]!.next).toEqual(["end_call"]);
    expect(runs.opt_out.record.ended).toEqual({ status: "ended", reason: "agent_closed" });
  });
});
