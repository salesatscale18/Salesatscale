/**
 * Chat benchmark conversations: a fixed regression set that runs FREE on every `npm test` (docs/BENCHMARKS.md, "Chat
 * set"). Eleven scripted test-lab chats (six at the default settings, a near-tier volume case, two with VAT sales
 * settings on their own accounts: amounts said including VAT, VAT always mentioned, and two with `unit_prices_when`:
 * up_front, with_quote_only), each a list of buyer messages with the scripted model rounds of each turn
 * (ScriptedLlm), through the real V2 chat turn and the real tools (tests/helpers/chat-benchmark.ts). No paid call.
 *
 * Each scenario's record is compared with tests/fixtures/chat-benchmark/baseline.json: the stable prompt's and the
 * tool list's hash, and per turn the per-turn context's hash, its price block, a hash of every request, the tools
 * called, every tool result as the model read it (masked), the reply and the turn's status. Any change to settings,
 * stages, tool results or wording that alters a default chat shows up as a diff in that one file.
 *
 * RE-RECORD deliberately, never to make a red test green without reading the diff:
 *   BENCH_RECORD=1 npx vitest run tests/integration/chat-benchmark.test.ts
 * then review `git diff tests/fixtures/chat-benchmark/baseline.json` and commit it with the reason in the commit
 * message ("re-recorded the chat benchmark: <what changed and why>").
 *
 * The checks after the baseline are the scenario's point in plain terms, so a re-record cannot silently bless a
 * scenario that no longer does what it is named for.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { users } from "@/db/schema";
import type { LlmRequest } from "@/lib/agent/llm";
import { createTestDb, type TestDb } from "../helpers/db";
import { BENCH_RECORD, baselineFor } from "../helpers/benchmark";
import { allResults, deal, quoteRef, say, use } from "../helpers/agent-lean";
import { runChatBenchmark, seedChatBenchAccount, type ChatBenchRecord, type ChatBenchRun, type ChatBenchScenario, type ChatBenchTurn } from "../helpers/chat-benchmark";

const BASELINE = "tests/fixtures/chat-benchmark/baseline.json";

const SET = [{ sku: "SNS-200", qty: 6 }, { sku: "GW-10", qty: 2 }, { sku: "PLAN-M", qty: 2 }];
const quoteArgs = (lines = SET, sites: number | null = 2, extra: Record<string, unknown> = {}) => ({
  lines, discount_percent: 0, offer: null, sites, remove_auto_added: null, exception: null, headline: "Fridge monitoring for your kitchens", assumed: null, ...extra,
});
const field = (key: string, value: string) => ({ key, value, provenance: "buyer" as const });
const objection = (buyerWords: string, step: number | null, attempt: boolean, status: "open" | "settled" | "dropped" = "open") =>
  ({ play: "too_expensive", buyer_words: buyerWords, step, attempt, status });

/** Details, recommendation, confirmed, the quote (scenarios 1, 3, 4 and 6 start this way). */
const toQuote = (p: string): ChatBenchTurn[] => [
  {
    buyer: "We run 2 restaurant kitchens with 6 fridges and want alerts when one gets warm.",
    rounds: [
      () => ({ content: [use(`${p}-1a`, "update_deal_state", deal(true, { updates: [field("business_type", "Restaurant"), field("sites", "2")] })), use(`${p}-1b`, "search_catalog", { query: "sensor gateway plan" })] }),
      () => ({ content: [use(`${p}-1c`, "update_deal_state", deal(true, { done: ["recommendation_given"] }))] }),
      () => ({ content: [say("Got it, two kitchens with six fridges. What fits is six fridge sensors with a gateway and the monitoring plan for each kitchen. Does that sound like what you need?")] }),
    ],
  },
  {
    buyer: "Yes, sounds right.",
    rounds: [
      () => ({ content: [use(`${p}-2a`, "update_deal_state", deal(true, { recommendation_confirmed: true })), use(`${p}-2b`, "check_fit", { lines: SET, sites: 2 })] }),
      () => ({ content: [use(`${p}-2c`, "create_quote", quoteArgs())] }),
      () => ({ content: [use(`${p}-2d`, "update_deal_state", deal(true, { done: ["order_form_offered"] }))] }),
      () => ({ content: [say("If this looks right, I'll send the order form now. Shall I?")] }),
    ],
  },
];

/** The first unit price in the newest price_question the model read, else "(none)". */
const unitPrice = (req: LlmRequest) => {
  const last = req.messages.at(-1);
  const blocks = Array.isArray(last?.content) ? (last.content as { type: string; content?: unknown }[]) : [];
  for (const b of blocks) {
    if (b.type !== "tool_result" || typeof b.content !== "string") continue;
    const q = (JSON.parse(b.content) as { price_question?: { unit_prices?: { items: { price?: string }[] } } }).price_question;
    if (q?.unit_prices) return q.unit_prices.items[0]?.price ?? "(none)";
  }
  return "(none)";
};

/** The newest unit prices the model read (price_question.unit_prices), or null. */
const unitPricesIn = (req: LlmRequest) =>
  (allResults(req).reverse().find((r) => (r.price_question as { unit_prices?: unknown } | undefined)?.unit_prices)?.price_question as { unit_prices: { say_basis?: string } } | undefined)?.unit_prices ?? null;
/** The newest ready quote the model read (create_quote), as the V2 view gives it. */
const quoteIn = (req: LlmRequest) =>
  allResults(req).reverse().find((r) => r.price_logic) as { totals: Record<string, string>; vat: Record<string, string>; price_logic: { totals: string[] } } | undefined;

/** Price asked twice, then the details and the quote, then the buyer asks about VAT (the VAT settings scenarios). */
const vatSettingsTurns = (p: string, unitReply: (req: LlmRequest) => string, quoteReply: (req: LlmRequest) => string, vatReply: (req: LlmRequest) => string): ChatBenchTurn[] => [
  {
    buyer: "Hi, how much does it cost?",
    rounds: [
      () => ({ content: [use(`${p}-1a`, "update_deal_state", deal(true, { price_asked: true, asked: ["business_type", "sites"] }))] }),
      () => ({ content: [say("Happy to give you the price. What kind of business is it, and how many sites?")] }),
    ],
  },
  {
    buyer: "Just tell me the price please.",
    rounds: [
      () => ({ content: [use(`${p}-2a`, "update_deal_state", deal(true, { price_asked: true }))] }),
      (req) => ({ content: [say(unitReply(req))] }),
    ],
  },
  {
    buyer: "A restaurant, one site, three fridges.",
    rounds: [
      () => ({ content: [use(`${p}-3a`, "update_deal_state", deal(true, { updates: [field("business_type", "Restaurant"), field("sites", "1")] }))] }),
      () => ({ content: [use(`${p}-3b`, "create_quote", quoteArgs([{ sku: "SNS-200", qty: 3 }, { sku: "GW-10", qty: 1 }, { sku: "PLAN-M", qty: 1 }], 1))] }),
      (req) => ({ content: [say(quoteReply(req))] }),
    ],
  },
  {
    buyer: "Is that with VAT?",
    rounds: [(req) => ({ content: [say(vatReply(req))] })],
  },
];

const SCENARIOS: ChatBenchScenario[] = [
  {
    id: "normal_path",
    title: "Details, recommendation confirmed, check_fit, create_quote, order form sent",
    turns: [
      ...toQuote("np"),
      {
        buyer: "Yes, send the order form.",
        rounds: [
          (req) => ({ content: [use("np-3a", "send_order_form", { quote: quoteRef(req) })] }),
          () => ({ content: [say("Here it is: fill in your company details, sign and pay.")] }),
        ],
      },
    ],
  },
  {
    id: "price_twice",
    title: "Price asked twice before the details: first what is missing, then the unit prices; then the details and the quote",
    turns: [
      {
        buyer: "Hi, how much does it cost?",
        rounds: [
          () => ({ content: [use("pt-1a", "update_deal_state", deal(true, { price_asked: true, asked: ["business_type", "sites"] }))] }),
          () => ({ content: [say("Happy to give you the price. What kind of business is it, and how many sites?")] }),
        ],
      },
      {
        buyer: "Just tell me the price please.",
        rounds: [
          () => ({ content: [use("pt-2a", "update_deal_state", deal(true, { price_asked: true }))] }),
          (req) => ({ content: [say(`Sure: a fridge sensor is ${unitPrice(req)} each, plus a gateway per site and a monthly plan. What kind of business is it, and how many sites?`)] }),
        ],
      },
      {
        buyer: "A restaurant, one site, three fridges.",
        rounds: [
          () => ({ content: [use("pt-3a", "update_deal_state", deal(true, { updates: [field("business_type", "Restaurant"), field("sites", "1")] }))] }),
          () => ({ content: [use("pt-3b", "create_quote", quoteArgs([{ sku: "SNS-200", qty: 3 }, { sku: "GW-10", qty: 1 }, { sku: "PLAN-M", qty: 1 }], 1))] }),
          () => ({ content: [say("Here is your quote. Shall I send the order form?")] }),
        ],
      },
    ],
  },
  {
    id: "too_expensive_twice",
    title: "\"Too expensive\" twice after the quote: the objection saved, its card, then check_offer on the second",
    turns: [
      ...toQuote("te"),
      {
        buyer: "Hmm, that is too expensive for us.",
        rounds: [
          () => ({ content: [use("te-3a", "update_deal_state", deal(true, { objection: objection("too expensive for us", 1, false) }))] }),
          () => ({ content: [say("I understand. Is it the total, or more than you planned to spend on this?")] }),
        ],
      },
      {
        buyer: "It's still too expensive. Can you do better?",
        rounds: [
          () => ({ content: [use("te-4a", "update_deal_state", deal(true, { objection: objection("still too expensive, can you do better", 4, true) }))] }),
          (req) => ({ content: [use("te-4b", "check_offer", { quote: quoteRef(req), reason: "next", lines: null, sites: null })] }),
          () => ({ content: [say("I can take a little off the one-time charges. Shall I update the quote?")] }),
        ],
      },
    ],
  },
  {
    id: "vat_question",
    title: "The buyer asks whether the quote includes VAT: the catalog's figures with the VAT apart",
    turns: [
      ...toQuote("vq"),
      {
        buyer: "Does that include VAT?",
        rounds: [
          () => ({ content: [use("vq-3a", "search_catalog", { query: "sensor gateway plan" })] }),
          () => ({ content: [say("The totals on the quote include VAT at 18%. Shall I send the order form?")] }),
        ],
      },
    ],
  },
  {
    id: "volume_near_tier",
    title: "A quantity that reaches a volume price (12 sensors, a price from 10), price asked twice: the unit prices with that tier",
    turns: [
      {
        buyer: "We have 12 fridges. How much would that cost?",
        rounds: [
          () => ({ content: [use("vt-1a", "update_deal_state", deal(true, { price_asked: true, asked: ["business_type", "sites"] }))] }),
          () => ({ content: [say("Happy to give you the price. What kind of business is it, and how many sites?")] }),
        ],
      },
      {
        buyer: "Please just give me the price first.",
        rounds: [
          () => ({ content: [use("vt-2a", "update_deal_state", deal(true, { price_asked: true }))] }),
          (req) => ({ content: [say(`A fridge sensor is ${unitPrice(req)} each, less from 10 sensors. What kind of business is it, and how many sites?`)] }),
        ],
      },
    ],
  },
  {
    id: "callback_when_stuck",
    title: "Stuck on price after the quote: the answers run out, the buyer cannot decide, a call back is requested",
    turns: [
      ...toQuote("cb"),
      {
        buyer: "That's too expensive.",
        rounds: [
          () => ({ content: [use("cb-3a", "update_deal_state", deal(true, { objection: objection("too expensive", 1, false) }))] }),
          () => ({ content: [say("I hear you. Is it the total, or more than you planned for this?")] }),
        ],
      },
      {
        buyer: "We only have 4,000 for this. It's still too much and I can't decide now.",
        rounds: [
          () => ({ content: [use("cb-4a", "update_deal_state", deal(true, { objection: objection("only 4,000, can't decide now", 5, true) }))] }),
          () => ({ content: [say("Would a short call with someone from our team help you decide?")] }),
        ],
      },
      {
        buyer: "Yes, have someone call me.",
        rounds: [
          () => ({ content: [use("cb-5a", "request_callback", { brief: "Price is over their 4,000 budget; wants to talk it through.", time: null })] }),
          () => ({ content: [say("Of course. Pick a time that suits you on the card below.")] }),
        ],
      },
    ],
  },
  {
    id: "volume_near_tier_80",
    title: "A quantity just under a volume price (9 sensors, a price from 10: within 20%), price asked twice: the unit prices and the catalog show that tier only",
    turns: [
      {
        buyer: "We have 9 fridges. How much would that cost?",
        rounds: [
          () => ({ content: [use("vn-1a", "update_deal_state", deal(true, { price_asked: true, asked: ["business_type", "sites"] }))] }),
          () => ({ content: [say("Happy to give you the price. What kind of business is it, and how many sites?")] }),
        ],
      },
      {
        buyer: "Please just give me the price first.",
        rounds: [
          () => ({ content: [use("vn-2a", "update_deal_state", deal(true, { price_asked: true })), use("vn-2b", "search_catalog", { query: "sensor" })] }),
          (req) => ({ content: [say(`A fridge sensor is ${unitPrice(req)} each, less from 10 sensors. What kind of business is it, and how many sites?`)] }),
        ],
      },
    ],
  },
  {
    id: "including_vat",
    title: "Sales setting amounts_said including_vat: the unit prices and the quote's totals said including VAT, the before-VAT figures under vat",
    settings: { amounts_said: "including_vat" },
    turns: vatSettingsTurns(
      "iv",
      (req) => `Sure: a fridge sensor is ${unitPrice(req)} each, plus a gateway per site and a monthly plan. What kind of business is it, and how many sites?`,
      (req) => `Here is your quote: ${quoteIn(req)!.totals.one_time} one time and ${quoteIn(req)!.totals.recurring}. Shall I send the order form?`,
      (req) => `Yes, those amounts include VAT. Before VAT it is ${quoteIn(req)!.vat.one_time_before_vat} one time.`,
    ),
  },
  {
    id: "vat_always",
    title: "Sales setting mention_vat always: amounts before VAT, the basis said once with the unit prices and the quote",
    settings: { mention_vat: "always" },
    turns: vatSettingsTurns(
      "va",
      (req) => `Sure: a fridge sensor is ${unitPrice(req)} each; ${unitPricesIn(req)!.say_basis}. What kind of business is it, and how many sites?`,
      (req) => `Here is your quote: ${quoteIn(req)!.totals.one_time} one time and ${quoteIn(req)!.totals.recurring}; ${quoteIn(req)!.price_logic.totals.at(-1)}. Shall I send the order form?`,
      (req) => `No, those are before VAT. With VAT it is ${quoteIn(req)!.vat.one_time_including_vat} one time.`,
    ),
  },
  {
    id: "unit_prices_up_front",
    title: "Sales setting unit_prices_when up_front: the first price question gets the unit prices; then the details and the quote",
    settings: { unit_prices_when: "up_front" },
    turns: [
      {
        buyer: "Hi, how much does it cost?",
        rounds: [
          () => ({ content: [use("uf-1a", "update_deal_state", deal(true, { price_asked: true, asked: ["business_type", "sites"] }))] }),
          (req) => ({ content: [say(`Sure: a fridge sensor is ${unitPrice(req)} each, plus a gateway per site and a monthly plan. What kind of business is it, and how many sites?`)] }),
        ],
      },
      {
        buyer: "A restaurant, one site, three fridges.",
        rounds: [
          () => ({ content: [use("uf-2a", "update_deal_state", deal(true, { updates: [field("business_type", "Restaurant"), field("sites", "1")] }))] }),
          () => ({ content: [use("uf-2b", "create_quote", quoteArgs([{ sku: "SNS-200", qty: 3 }, { sku: "GW-10", qty: 1 }, { sku: "PLAN-M", qty: 1 }], 1))] }),
          (req) => ({ content: [say(`Here is your quote: ${quoteIn(req)!.totals.one_time} one time and ${quoteIn(req)!.totals.recurring}. Shall I send the order form?`)] }),
        ],
      },
    ],
  },
  {
    id: "unit_prices_with_quote_only",
    title: "Sales setting unit_prices_when with_quote_only: price asked twice, no unit prices (the call back offered on the second); lookups show no price; then the quote",
    settings: { unit_prices_when: "with_quote_only" },
    turns: [
      {
        buyer: "Hi, how much does it cost?",
        rounds: [
          () => ({ content: [use("wq-1a", "update_deal_state", deal(true, { price_asked: true, asked: ["business_type", "sites"] })), use("wq-1b", "search_catalog", { query: "sensor gateway plan" })] }),
          () => ({ content: [say("You will get the exact price with the quote. What kind of business is it, and how many sites?")] }),
        ],
      },
      {
        buyer: "Just tell me the price please.",
        rounds: [
          () => ({ content: [use("wq-2a", "update_deal_state", deal(true, { price_asked: true }))] }),
          () => ({ content: [say("The exact price comes with the quote. What kind of business is it, and how many sites? If you would rather not say now, someone from the team can call you.")] }),
        ],
      },
      {
        buyer: "A restaurant, one site, three fridges.",
        rounds: [
          () => ({ content: [use("wq-3a", "update_deal_state", deal(true, { updates: [field("business_type", "Restaurant"), field("sites", "1")] })), use("wq-3b", "check_fit", { lines: [{ sku: "SNS-200", qty: 3 }, { sku: "GW-10", qty: 1 }, { sku: "PLAN-M", qty: 1 }], sites: 1 })] }),
          () => ({ content: [use("wq-3c", "create_quote", quoteArgs([{ sku: "SNS-200", qty: 3 }, { sku: "GW-10", qty: 1 }, { sku: "PLAN-M", qty: 1 }], 1))] }),
          (req) => ({ content: [say(`Here is your quote: ${quoteIn(req)!.totals.one_time} one time and ${quoteIn(req)!.totals.recurring}. Shall I send the order form?`)] }),
        ],
      },
    ],
  },
];

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let acc: string;
let userId: string;
const runs: Record<string, ChatBenchRun> = {};

beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  const [admin] = await db.insert(users).values({ clerkId: "c_chat_bench", email: "chat-bench@platform.test", role: "super_admin" }).returning();
  userId = admin.id;
  acc = await seedChatBenchAccount(db, userId, "Chatbench");
  for (const s of SCENARIOS) {
    // A scenario with sales settings runs on its own account (the same seed, those settings stored on its draft).
    const on = s.settings ? await seedChatBenchAccount(db, userId, `Chatbench${s.id.replace(/[^a-z]/gi, "")}`, { settings: s.settings }) : acc;
    runs[s.id] = await runChatBenchmark(db, on, userId, s);
  }
}, 300_000);
afterAll(async () => t?.close());

const records = () => Object.fromEntries(SCENARIOS.map((s) => [s.id, runs[s.id].record]));
const resultsOf = (id: string, tool: string) => runs[id].record.turns.flatMap((x) => x.results).filter((r) => r.tool === tool).map((r) => r.result as Record<string, unknown>);

describe("chat benchmark conversations: the baseline", () => {
  it("every scenario matches tests/fixtures/chat-benchmark/baseline.json (re-record: BENCH_RECORD=1, see the header)", () => {
    const base = baselineFor<ChatBenchRecord>(BASELINE, records(), "Chat benchmark conversations (tests/integration/chat-benchmark.test.ts). Re-record only on purpose: BENCH_RECORD=1, with the reason in the commit.");
    expect(base, `no baseline yet: BENCH_RECORD=1 npx vitest run tests/integration/chat-benchmark.test.ts`).not.toBeNull();
    expect(Object.keys(base!.scenarios)).toEqual(SCENARIOS.map((s) => s.id));
    // One scenario at a time, so a failure names it and shows only its diff.
    for (const s of SCENARIOS) expect(runs[s.id].record, `chat benchmark "${s.id}" differs from the baseline`).toEqual(base!.scenarios[s.id]);
    if (BENCH_RECORD) console.info(`chat benchmark: re-recorded ${BASELINE} (${SCENARIOS.length} scenarios)`);
  });
});

describe("chat benchmark conversations: each scenario does what it is named for", () => {
  it("every turn replied, on the V2 prompt, and every scripted round ran", () => {
    for (const s of SCENARIOS) {
      const r = runs[s.id].record;
      expect(r.turns.map((x) => x.status), s.id).toEqual(s.turns.map(() => "replied"));
      expect(r.prompt.chars, s.id).toBeGreaterThan(2_000);
      for (const [i, turn] of s.turns.entries()) expect(runs[s.id].requests[i].length, `${s.id} turn ${i + 1}`).toBe(turn.rounds.length);
    }
    // One stable prompt for the default set (same account, same version); a VAT setting changes the prompt's VAT line.
    const defaults = SCENARIOS.filter((s) => !s.settings);
    expect(new Set(defaults.map((s) => runs[s.id].record.prompt.sha256)).size).toBe(1);
    for (const s of SCENARIOS.filter((x) => x.settings)) expect(runs[s.id].record.prompt.sha256, s.id).not.toBe(runs[defaults[0].id].record.prompt.sha256);
  });

  it("1 normal path: a ready quote, then the order form sent", () => {
    expect(resultsOf("normal_path", "create_quote")[0]).toMatchObject({ status: "ready" });
    expect(resultsOf("normal_path", "send_order_form")).toHaveLength(1);
    expect(JSON.stringify(resultsOf("normal_path", "send_order_form")[0])).not.toMatch(/"error"/);
  });

  it("2 price asked twice: first what the quote needs, then the unit prices before VAT; then the quote", () => {
    const [first, second, third] = resultsOf("price_twice", "update_deal_state");
    expect(first.price_question).toEqual({ asks: 1, missing: ["Business type", "Number of sites"] });
    expect((second.price_question as { unit_prices?: unknown }).unit_prices).toBeTruthy();
    expect(third.price_question).toBeUndefined();
    expect(runs.price_twice.record.turns[1].reply).toContain("₪500.00");
    expect(resultsOf("price_twice", "create_quote")[0]).toMatchObject({ status: "ready" });
  });

  it("3 too expensive twice: the card with the first save, then an offer from check_offer", () => {
    const saves = resultsOf("too_expensive_twice", "update_deal_state").filter((r) => r.objection_card);
    expect(saves.length).toBe(2);
    const offer = resultsOf("too_expensive_twice", "check_offer")[0];
    expect(offer.offer).toBeTruthy();
  });

  it("4 VAT question: the catalog's amounts come with the VAT as a fact apart", () => {
    const vat = JSON.stringify(resultsOf("vat_question", "search_catalog").at(-1));
    expect(vat).toMatch(/VAT/);
  });

  it("5 volume near a tier: the unit prices carry the tier the quantity reaches (from 10), not the one above (from 50)", () => {
    const q = resultsOf("volume_near_tier", "update_deal_state")[1].price_question as { unit_prices: { items: { item: string; volume?: string[] }[] } };
    const sensor = q.unit_prices.items.find((x) => x.item === "fridge sensor")!;
    expect(sensor.volume).toEqual(["from 10: ₪450.00"]);
  });

  it("5b volume just under a tier (9 of 10): the unit prices and the catalog give that tier, not the one from 50", () => {
    const q = resultsOf("volume_near_tier_80", "update_deal_state")[1].price_question as { unit_prices: { items: { item: string; volume?: string[] }[] } };
    expect(q.unit_prices.items.find((x) => x.item === "fridge sensor")!.volume).toEqual(["from 10: ₪450.00"]);
    const items = resultsOf("volume_near_tier_80", "search_catalog")[0].items as { sku: string; volume_prices?: string[] }[];
    expect(items.find((i) => i.sku === "SNS-200")!.volume_prices).toEqual(["one-time from 10: ₪450.00"]);
    // The VAT scenario's buyer named 6 fridges (under 80% of 10): the catalog gives no volume price.
    const vat = resultsOf("vat_question", "search_catalog").at(-1)!.items as { sku: string; volume_prices?: string[] }[];
    expect(vat.find((i) => i.sku === "SNS-200")!.volume_prices).toEqual([]);
  });

  it("7 including VAT: unit prices and totals including VAT (never twice), the before-VAT figures under vat, no figure refused", () => {
    const [, second] = resultsOf("including_vat", "update_deal_state");
    const u = (second.price_question as { unit_prices: { items: { item: string; price?: string }[]; vat: Record<string, unknown> } }).unit_prices;
    expect(u.items.find((x) => x.item === "fridge sensor")!.price).toBe("₪590.00");
    expect(u.vat).toMatchObject({ amounts: "including VAT", rate: "18%", mention: "only if the buyer asks about VAT" });
    const q = resultsOf("including_vat", "create_quote")[0];
    expect(q.totals).toEqual({ one_time: "₪2,430.00", recurring: "₪90.00/month" });
    expect(q.vat).toMatchObject({ amounts_in_totals: "including VAT", one_time_before_vat: "₪2,059.32", recurring_before_vat: "₪76.27/month" });
    expect((q.price_logic as { unit_prices: string[] }).unit_prices[0]).toBe("each fridge sensor: ₪590.00");
    expect(runs.including_vat.record.turns.map((x) => x.reply)).toEqual([
      expect.any(String),
      expect.stringContaining("₪590.00"),
      "Here is your quote: ₪2,430.00 one time and ₪90.00/month. Shall I send the order form?",
      "Yes, those amounts include VAT. Before VAT it is ₪2,059.32 one time.",
    ]);
    expect(runs.including_vat.record.turns.flatMap((x) => x.calls)).not.toContain("reply_figures");
  });

  it("8 VAT always: before VAT, with the basis part once (unit prices say_basis, the quote's last part)", () => {
    const [, second] = resultsOf("vat_always", "update_deal_state");
    expect((second.price_question as { unit_prices: { say_basis?: string } }).unit_prices.say_basis).toBe("these prices are before VAT");
    const q = resultsOf("vat_always", "create_quote")[0];
    expect((q.price_logic as { totals: string[] }).totals.at(-1)).toBe("these prices are before VAT");
    expect(q.vat).toMatchObject({ mention: "once with the amounts, as the part that states it says" });
    expect(runs.vat_always.record.turns[2].reply).toBe("Here is your quote: ₪2,059.32 one time and ₪76.27/month; these prices are before VAT. Shall I send the order form?");
  });

  it("9 unit prices up front: the first price question gets the unit prices, then the quote", () => {
    const [first] = resultsOf("unit_prices_up_front", "update_deal_state");
    expect(first.price_question).toMatchObject({ asks: 1, missing: ["Business type", "Number of sites"], unit_prices: expect.anything() });
    expect(String(first.next)).toMatch(/^give the unit prices/);
    expect(runs.unit_prices_up_front.record.turns[0].reply).toContain("₪500.00");
    expect(resultsOf("unit_prices_up_front", "create_quote")[0]).toMatchObject({ status: "ready" });
    expect(runs.unit_prices_up_front.record.turns.flatMap((x) => x.calls)).not.toContain("reply_figures");
  });

  it("10 unit prices with the quote only: no unit prices on either ask, the call back from the second; no price in lookups; then the quote", () => {
    const [first, second] = resultsOf("unit_prices_with_quote_only", "update_deal_state");
    expect(first.price_question).toEqual({ asks: 1, missing: ["Business type", "Number of sites"] });
    expect(second.price_question).toEqual({ asks: 2, missing: ["Business type", "Number of sites"] });
    expect(String(first.next)).toMatch(/^say the exact price comes with the quote/);
    expect(String(first.next)).not.toContain("call back");
    expect(String(second.next)).toContain("offer a call back from the team or carry on");
    for (const tool of ["search_catalog", "check_fit"]) expect(JSON.stringify(resultsOf("unit_prices_with_quote_only", tool)[0]), tool).not.toMatch(/₪/);
    expect(resultsOf("unit_prices_with_quote_only", "create_quote")[0]).toMatchObject({ status: "ready" });
    expect(runs.unit_prices_with_quote_only.record.turns.flatMap((x) => x.calls)).not.toContain("reply_figures");
  });

  it("6 callback when stuck: the objection recorded, then the callback request answered", () => {
    expect(resultsOf("callback_when_stuck", "update_deal_state").some((r) => r.objection_card)).toBe(true);
    const cb = resultsOf("callback_when_stuck", "request_callback")[0];
    expect(cb).toBeTruthy();
    expect(JSON.stringify(cb)).not.toMatch(/"error"/);
  });
});
