/**
 * Chat benchmark conversations: a fixed regression set that runs FREE on every `npm test` (docs/BENCHMARKS.md, "Chat
 * set"). Six scripted test-lab chats, each a list of buyer messages with the scripted model rounds of each turn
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
import { deal, quoteRef, say, use } from "../helpers/agent-lean";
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
  for (const s of SCENARIOS) runs[s.id] = await runChatBenchmark(db, acc, userId, s);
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
    // One stable prompt for the whole set (same account, same version).
    expect(new Set(SCENARIOS.map((s) => runs[s.id].record.prompt.sha256)).size).toBe(1);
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

  it("6 callback when stuck: the objection recorded, then the callback request answered", () => {
    expect(resultsOf("callback_when_stuck", "update_deal_state").some((r) => r.objection_card)).toBe(true);
    const cb = resultsOf("callback_when_stuck", "request_callback")[0];
    expect(cb).toBeTruthy();
    expect(JSON.stringify(cb)).not.toMatch(/"error"/);
  });
});
