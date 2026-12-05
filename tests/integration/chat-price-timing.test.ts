/**
 * Sales settings, step 4: `unit_prices_when` on a V2 CHAT, through the real chat turn and tools (ScriptedLlm only, no
 * paid call), on the chat benchmark's catalog (tests/helpers/chat-benchmark.ts). As on a voice call
 * (tests/integration/voice-price-timing.test.ts):
 * - `second_ask` (the default, stored explicitly): the first ask asks for what is missing, the second gets the unit prices.
 * - `up_front`: the FIRST price question gets the unit prices (the answer the 2nd ask gets by default); the generated
 *   rule lines are in the prompt; then the details and the quote.
 * - `with_quote_only`: three price questions, never the unit prices (each asks for what the quote needs, from the
 *   second with the call back or carrying on); search_catalog and check_fit show no price before the quote; then the
 *   details and the quote, whose amounts the reply may say.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { toolCalls, users } from "@/db/schema";
import type { LlmRequest } from "@/lib/agent/llm";
import { PRICES_WITH_QUOTE } from "@/lib/agent/tools";
import { CHAT_PRICE_NEXT } from "@/lib/agent/v2/price-ask";
import { PRICES_WITH_QUOTE_LINE } from "@/lib/agent/v2/stage";
import {
  DEFAULT_SALES_SETTINGS, PRICE_ASKED_AGAIN, PRICE_BEFORE_QUOTE, priceAskedAgainRule, priceBeforeQuoteRule, ruleLine, type UnitPricesWhen,
} from "@/lib/sales-core";
import { createTestDb, type TestDb } from "../helpers/db";
import { allResults, deal, lastResults, say, use } from "../helpers/agent-lean";
import { runChatBenchmark, seedChatBenchAccount, type ChatBenchRun } from "../helpers/chat-benchmark";

const MISSING = ["Business type", "Number of sites"];
const SMALL = [{ sku: "SNS-200", qty: 3 }, { sku: "GW-10", qty: 1 }, { sku: "PLAN-M", qty: 1 }];
const QUOTE = { lines: SMALL, discount_percent: 0, offer: null, sites: 1, remove_auto_added: null, exception: null, headline: "Fridge monitoring", assumed: null };
const details = { updates: [{ key: "business_type", value: "Restaurant", provenance: "buyer" as const }, { key: "sites", value: "1", provenance: "buyer" as const }] };

type Unit = { items: { item: string; price?: string }[] };
const unitOf = (req: LlmRequest) => (lastResults(req).find((r) => (r.price_question as { unit_prices?: unknown } | undefined)?.unit_prices)?.price_question as { unit_prices: Unit } | undefined)?.unit_prices;
const quoteOf = (req: LlmRequest) => allResults(req).reverse().find((r) => r.price_logic) as { totals: Record<string, string> };

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
const runs: Partial<Record<UnitPricesWhen, ChatBenchRun>> = {};

beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  const [u] = await db.insert(users).values({ clerkId: "c_chat_price_timing", email: "chat-price-timing@platform.test", role: "super_admin" }).returning();

  const second = await seedChatBenchAccount(db, u.id, "Timingsecond", { settings: { unit_prices_when: "second_ask" } });
  runs.second_ask = await runChatBenchmark(db, second, u.id, {
    id: "second", title: "second_ask",
    turns: [
      {
        buyer: "Hi, how much does it cost?",
        rounds: [
          () => ({ content: [use("sa-1a", "update_deal_state", deal(true, { price_asked: true, asked: ["business_type", "sites"] }))] }),
          () => ({ content: [say("Happy to give you the price. What kind of business is it, and how many sites?")] }),
        ],
      },
      {
        buyer: "Just tell me the price please.",
        rounds: [
          () => ({ content: [use("sa-2a", "update_deal_state", deal(true, { price_asked: true }))] }),
          (req) => ({ content: [say(`A fridge sensor is ${unitOf(req)!.items[0].price} each. What kind of business is it?`)] }),
        ],
      },
    ],
  });

  const upFront = await seedChatBenchAccount(db, u.id, "Timingupfront", { settings: { unit_prices_when: "up_front" } });
  runs.up_front = await runChatBenchmark(db, upFront, u.id, {
    id: "up", title: "up_front",
    turns: [
      {
        buyer: "Hi, how much does it cost?",
        rounds: [
          () => ({ content: [use("uf-1a", "update_deal_state", deal(true, { price_asked: true, asked: ["business_type", "sites"] }))] }),
          (req) => ({ content: [say(`A fridge sensor is ${unitOf(req)!.items[0].price} each, plus a gateway per site and a monthly plan. What kind of business is it, and how many sites?`)] }),
        ],
      },
      {
        buyer: "A restaurant, one site, three fridges.",
        rounds: [
          () => ({ content: [use("uf-2a", "update_deal_state", deal(true, details))] }),
          () => ({ content: [use("uf-2b", "create_quote", QUOTE)] }),
          (req) => ({ content: [say(`That is ${quoteOf(req).totals.one_time} one time. Shall I send the order form?`)] }),
        ],
      },
    ],
  });

  const withQuote = await seedChatBenchAccount(db, u.id, "Timingwithquote", { settings: { unit_prices_when: "with_quote_only" } });
  runs.with_quote_only = await runChatBenchmark(db, withQuote, u.id, {
    id: "wq", title: "with_quote_only",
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
          () => ({ content: [say("The exact price comes with the quote. What kind of business is it? If you would rather not say now, someone from the team can call you.")] }),
        ],
      },
      {
        buyer: "Come on, what does a sensor cost?",
        rounds: [
          () => ({ content: [use("wq-3a", "update_deal_state", deal(true, { price_asked: true }))] }),
          () => ({ content: [say("I can give it to you with the quote in a moment. How many sites do you have?")] }),
        ],
      },
      {
        buyer: "A restaurant, one site, three fridges.",
        rounds: [
          () => ({ content: [use("wq-4a", "update_deal_state", deal(true, details)), use("wq-4b", "check_fit", { lines: SMALL, sites: 1 })] }),
          () => ({ content: [use("wq-4c", "create_quote", QUOTE)] }),
          (req) => ({ content: [say(`That is ${quoteOf(req).totals.one_time} one time. Shall I send the order form?`)] }),
        ],
      },
    ],
  });
}, 180_000);
afterAll(async () => t?.close());

const resultsOf = (when: UnitPricesWhen, tool: string) => runs[when]!.record.turns.flatMap((x) => x.results).filter((r) => r.tool === tool).map((r) => r.result as Record<string, unknown>);
const statuses = (when: UnitPricesWhen) => runs[when]!.record.turns.map((x) => x.status);
const figureRefused = async (when: UnitPricesWhen) =>
  (await db.select().from(toolCalls).where(eq(toolCalls.conversationId, runs[when]!.conversationId))).some((r) => r.name === "reply_figures");

describe("chat unit_prices_when: second_ask (stored explicitly)", () => {
  it("today's prompt rules; ask first, unit prices from the second ask", async () => {
    expect(statuses("second_ask")).toEqual(["replied", "replied"]);
    const system = runs.second_ask!.requests[0][0].system[0];
    expect(system).toContain(`${ruleLine(PRICE_BEFORE_QUOTE)}\n${ruleLine(PRICE_ASKED_AGAIN)}\n`);
    const [first, second] = resultsOf("second_ask", "update_deal_state");
    expect(first.price_question).toEqual({ asks: 1, missing: MISSING });
    expect(first.next).toBe(CHAT_PRICE_NEXT.ask(MISSING));
    expect((second.price_question as { unit_prices?: unknown }).unit_prices).toBeTruthy();
    expect(runs.second_ask!.record.turns[1].reply).toContain("₪500.00");
    expect(await figureRefused("second_ask")).toBe(false);
  });
});

describe("chat unit_prices_when: up_front", () => {
  it("the prompt carries the generated up_front rules", () => {
    expect(statuses("up_front")).toEqual(["replied", "replied"]);
    const system = runs.up_front!.requests[0][0].system[0];
    expect(system).toContain(`${ruleLine(priceBeforeQuoteRule(DEFAULT_SALES_SETTINGS, "up_front"))}\n${ruleLine(priceAskedAgainRule(DEFAULT_SALES_SETTINGS, "up_front"))}\n`);
    expect(system).not.toContain(ruleLine(PRICE_BEFORE_QUOTE));
  });

  it("the FIRST price question gets the unit prices and how the total is built; the reply says them, no figure refused", async () => {
    const [first] = resultsOf("up_front", "update_deal_state");
    expect(first.price_question).toMatchObject({ asks: 1, missing: MISSING, unit_prices: { items: expect.arrayContaining([expect.objectContaining({ item: "fridge sensor", price: "₪500.00" })]) } });
    expect(first.next).toBe(CHAT_PRICE_NEXT.unitPrices(MISSING, DEFAULT_SALES_SETTINGS));
    expect(runs.up_front!.record.turns[0].reply).toContain("₪500.00");
    expect(await figureRefused("up_front")).toBe(false);
  });

  it("then the details and a ready quote", () => {
    expect(resultsOf("up_front", "create_quote")[0]).toMatchObject({ status: "ready" });
  });
});

describe("chat unit_prices_when: with_quote_only", () => {
  it("the prompt carries the generated with_quote_only rules; the stage says prices come only with the quote", () => {
    expect(statuses("with_quote_only")).toEqual(["replied", "replied", "replied", "replied"]);
    const system = runs.with_quote_only!.requests[0][0].system;
    expect(system[0]).toContain(`${ruleLine(priceBeforeQuoteRule(DEFAULT_SALES_SETTINGS, "with_quote_only"))}\n${ruleLine(priceAskedAgainRule(DEFAULT_SALES_SETTINGS, "with_quote_only"))}\n`);
    expect(system[1]).toContain(PRICES_WITH_QUOTE_LINE);
  });

  it("three price questions, never the unit prices; from the second, the call back or carrying on", () => {
    const [first, second, third] = resultsOf("with_quote_only", "update_deal_state");
    for (const [r, asks] of [[first, 1], [second, 2], [third, 3]] as const) expect(r.price_question, `ask ${asks}`).toEqual({ asks, missing: MISSING });
    expect(first.next).toBe(CHAT_PRICE_NEXT.withQuote(MISSING));
    expect(second.next).toBe(CHAT_PRICE_NEXT.withQuote(MISSING, true));
    expect(third.next).toBe(CHAT_PRICE_NEXT.withQuote(MISSING, true));
    expect(String(second.next)).toContain("offer a call back from the team or carry on");
    expect(runs.with_quote_only!.record.turns[2].price_block).toContain("asked the price 3 times, this message included");
    expect(runs.with_quote_only!.record.turns[2].price_block).not.toContain("unit prices");
  });

  it("search_catalog and check_fit show no price before the quote", () => {
    const search = resultsOf("with_quote_only", "search_catalog")[0];
    expect(search.prices).toBe(PRICES_WITH_QUOTE);
    expect(JSON.stringify(search)).not.toMatch(/₪/);
    const fit = resultsOf("with_quote_only", "check_fit")[0];
    expect(fit.prices).toBe(PRICES_WITH_QUOTE);
    expect(JSON.stringify(fit)).not.toMatch(/₪/);
  });

  it("then the quote: ready, its amounts said, no figure refused", async () => {
    expect(resultsOf("with_quote_only", "create_quote")[0]).toMatchObject({ status: "ready" });
    expect(runs.with_quote_only!.record.turns[3].reply).toMatch(/^That is ₪[\d,.]+ one time\./);
    expect(await figureRefused("with_quote_only")).toBe(false);
  });
});
