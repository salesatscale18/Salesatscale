/**
 * V2 chat, VAT and the quote (Voice's three V2 test chats, 4 Dec 2026), ScriptedLlm only (no model is ever called).
 * The owner's rule: amounts are said before VAT, and VAT is mentioned only if the buyer asks.
 * 1. The unit-prices result: plain amounts, the VAT a fact apart (only if asked), a `next` that forbids VAT words.
 * 2. create_quote as the model reads it: totals before VAT, every VAT figure under the only-if-asked fact, the price
 *    logic (each main product's unit price, the quantities, each total), and a `next` that leads with it. The stored
 *    result keeps the totals including VAT: a buyer who asks gets that figure past the figure check.
 * 3. The rule line and the per-turn price block carry "no VAT words unless the buyer asks".
 * 4. Volume prices only when relevant (the buyer's quantity reaches a tier, or they ask).
 * 5. A second save of the same open objection in one turn is a no-op, server-side.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { priceListEntries, toolCalls, users } from "@/db/schema";
import type { LlmRequest } from "@/lib/agent/llm";
import { startTestLabChat } from "@/lib/chat/start";
import { readDealState } from "@/lib/agent/service";
import { CHAT_PRICE_NEXT, PRICE_VAT_LINE } from "@/lib/agent/v2/price-ask";
import { CHAT_PRICES_LINE } from "@/lib/agent/v2/prompt";
import { VAT_MENTION } from "@/lib/agent/v2/tools";
import { OBJECTION_ALREADY_SAVED } from "@/lib/agent/v2/objection-once";
import { PRICE_LOGIC_ORDER } from "@/lib/agent/v2/price-logic";
import { createTestDb, type TestDb } from "../helpers/db";
import { allResults, deal, lastResults, runScenario, say, seedLeanAccount, use, type Scenario, type ScenarioRun } from "../helpers/agent-lean";

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let admin: string;
let acc: string;

const SMALL = [{ sku: "SNS-200", qty: 3 }, { sku: "GW-10", qty: 1 }, { sku: "PLAN-M", qty: 1 }];
const quoteArgs = { lines: SMALL, discount_percent: 0, offer: null, sites: 1, remove_auto_added: null, exception: null, headline: "Fridge monitoring", assumed: null };

const VAT_WORDS = /\bVAT\b|including/i;

type Logic = { unit_prices: string[]; quantities: string; totals: string[] };
const quoteOf = (req: LlmRequest) => lastResults(req).find((r) => r.price_logic) as { price_logic: Logic; totals: Record<string, string>; vat: Record<string, string> };
const vatOfQuote = (req: LlmRequest) => (allResults(req).reverse().find((r) => r.price_logic)?.vat ?? {}) as Record<string, string>;

const unitPrices = (req: LlmRequest) =>
  (lastResults(req).find((r) => r.price_question)?.price_question as { unit_prices: { items: { item: string; price?: string; fee?: string; volume?: string[] }[]; vat: unknown } }).unit_prices;

/** Price asked twice with a quantity named (12 sensors), then the quote, then the buyer asks about VAT. */
const VAT_CHAT: Scenario = {
  id: "vat-chat",
  title: "Unit prices, the quote, VAT only when asked",
  turns: [
    {
      buyer: "Hi, how much for 12 sensors?",
      rounds: (v2) => [
        () => ({ content: [use("vc-1a", "update_deal_state", deal(v2, { price_asked: true, asked: ["business_type"] }))] }),
        () => ({ content: [say("Happy to give you the price. What kind of business is it for?")] }),
      ],
    },
    {
      buyer: "Just tell me the price please.",
      rounds: (v2) => [
        () => ({ content: [use("vc-2a", "update_deal_state", deal(v2, { price_asked: true, asked: ["business_type"] }))] }),
        (req) => ({ content: [say(`Sure: a fridge sensor is ${unitPrices(req).items[0].price} each, and ${unitPrices(req).items[0].volume?.[0] ?? ""}. What kind of business is it?`)] }),
      ],
    },
    {
      buyer: "A restaurant, one site.",
      rounds: (v2) => [
        () => ({ content: [use("vc-3a", "update_deal_state", deal(v2, { updates: [{ key: "business_type", value: "Restaurant", provenance: "buyer" }, { key: "sites", value: "1", provenance: "buyer" }] }))] }),
        () => ({ content: [use("vc-3b", "create_quote", quoteArgs)] }),
        (req) => {
          const q = quoteOf(req);
          return { content: [say(`${q.price_logic.unit_prices.join("; ")}. For ${q.price_logic.quantities}: ${q.totals.one_time} one time and ${q.totals.recurring}. Shall I send the order form?`)] };
        },
      ],
    },
    {
      buyer: "Is that with VAT? What is the total including VAT?",
      rounds: () => [(req) => ({ content: [say(`Those amounts are before VAT. Including VAT (${vatOfQuote(req).rate}) it is ${vatOfQuote(req).one_time_including_vat} one time.`)] })],
    },
  ],
};

/** Price asked twice, no quantity named: no volume prices. */
const NO_QTY: Scenario = {
  id: "no-qty",
  title: "Unit prices with no quantity named",
  turns: [
    {
      buyer: "How much does it cost?",
      rounds: (v2) => [
        () => ({ content: [use("nq-1a", "update_deal_state", deal(v2, { price_asked: true, asked: ["business_type"] }))] }),
        () => ({ content: [say("What kind of business is it for?")] }),
      ],
    },
    {
      buyer: "Just the price please.",
      rounds: (v2) => [
        () => ({ content: [use("nq-2a", "update_deal_state", deal(v2, { price_asked: true }))] }),
        (req) => ({ content: [say(`A fridge sensor is ${unitPrices(req).items[0].price}.`)] }),
      ],
    },
  ],
};

const TOO_EXPENSIVE = { play: "too_expensive", buyer_words: "too expensive", step: 1, attempt: false, status: "open" as const };
/** Two saves of the same open objection in one turn. */
const TWICE: Scenario = {
  id: "objection-twice",
  title: "The same objection saved twice in one turn",
  turns: [
    {
      buyer: "Hmm, that sounds too expensive.",
      rounds: (v2) => [
        () => ({ content: [use("ot-1a", "update_deal_state", deal(v2, { objection: TOO_EXPENSIVE })), use("ot-1b", "update_deal_state", deal(v2, { objection: TOO_EXPENSIVE }))] }),
        () => ({ content: [use("ot-1c", "update_deal_state", deal(v2, { objection: { ...TOO_EXPENSIVE, step: 2 } }))] }),
        () => ({ content: [say("I hear you. Is it the total, or the monthly part?")] }),
      ],
    },
  ],
};

let vatRun: ScenarioRun;
let noQtyRun: ScenarioRun;
let twiceRun: ScenarioRun;

beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  [{ id: admin }] = await db.insert(users).values({ clerkId: "chat-vat", email: "chat-vat@x.test", firstName: "Cv", role: "super_admin" }).returning();
  acc = await seedLeanAccount(db, admin, "Chatvat");
  // A volume price for the sensor: ₪531 (including VAT 18%) from 10, ₪450.00 before VAT.
  await db.update(priceListEntries).set({ oneTimeTiers: [{ minQty: 10, priceMinor: 53_100 }] }).where(and(eq(priceListEntries.accountId, acc), eq(priceListEntries.sku, "SNS-200")));
  const v2Chat = async () => (await startTestLabChat(db, acc, admin, { language: "en", promptV2By: { id: admin, role: "super_admin" } }))!;
  vatRun = await runScenario(db, acc, VAT_CHAT, true, v2Chat);
  noQtyRun = await runScenario(db, acc, NO_QTY, true, v2Chat);
  twiceRun = await runScenario(db, acc, TWICE, true, v2Chat);
});
afterAll(async () => t.close());

const req = (r: ScenarioRun, turn: number, round: number) => r.turns[turn - 1].requests[round - 1];
const rowsOf = (r: ScenarioRun) => db.select().from(toolCalls).where(eq(toolCalls.conversationId, r.conversationId));

describe("V2 chat VAT: the rule line and the per-turn price block", () => {
  it("both say amounts before VAT, no VAT words unless the buyer asks", () => {
    expect(vatRun.turns.map((x) => x.status)).toEqual(["replied", "replied", "replied", "replied"]);
    expect(CHAT_PRICES_LINE).toContain("Amounts are said before VAT, with no VAT words (not even \"before VAT\") unless the buyer asks about VAT; then answer from the result's vat facts.");
    expect(req(vatRun, 1, 1).system[0]).toContain(CHAT_PRICES_LINE);
    expect(req(vatRun, 1, 1).system[1]).toContain(`## Price question\nThe buyer asked the price 1 time`);
    expect(req(vatRun, 1, 1).system[1]).toContain(PRICE_VAT_LINE);
  });
});

describe("V2 chat VAT: the unit-prices turn", () => {
  it("plain amounts, the VAT a fact apart (only if asked), and a next that forbids VAT words", () => {
    const [saved] = lastResults(req(vatRun, 2, 2));
    const u = unitPrices(req(vatRun, 2, 2));
    expect(u.vat).toEqual({ amounts: "before VAT", rate: "18%", mention: VAT_MENTION });
    expect(JSON.stringify(u.items)).not.toMatch(VAT_WORDS);
    expect(saved.next).toBe(CHAT_PRICE_NEXT.unitPrices(["Business type", "Number of sites"]));
    expect(saved.next).toContain("as plain amounts, with no VAT words (not even \"before VAT\") unless the buyer asked about VAT");
    expect(vatRun.turns[1].text).not.toMatch(VAT_WORDS);
  });

  it("volume: the buyer named 12 sensors (a tier from 10), so the sensor's tier is there; the gateway has none", async () => {
    const u = unitPrices(req(vatRun, 2, 2));
    expect(u.items).toContainEqual({ item: "fridge sensor", per: "device", price: "₪500.00", volume: ["from 10: ₪450.00"] });
    expect(u.items.find((i) => i.item === "gateway")).not.toHaveProperty("volume");
    expect((await rowsOf(vatRun)).some((r) => r.name === "reply_figures")).toBe(false);
  });

  it("volume: no quantity named and no volume question, so no volume price", () => {
    expect(noQtyRun.turns.map((x) => x.status)).toEqual(["replied", "replied"]);
    const u = unitPrices(req(noQtyRun, 2, 2));
    expect(u.items).toContainEqual({ item: "fridge sensor", per: "device", price: "₪500.00" });
    expect(JSON.stringify(u)).not.toContain("from 10");
  });
});

describe("V2 chat VAT: create_quote", () => {
  it("the model reads before-VAT totals and the price logic; every VAT figure only under the only-if-asked fact", () => {
    const q = lastResults(req(vatRun, 3, 3))[0];
    expect(q.status).toBe("ready");
    expect(q).not.toHaveProperty("price_basis");
    // 3 sensors at ₪500, a gateway at ₪559.32, installation (no price): ₪2,059.32 one time; the plan ₪76.27 a month.
    expect(q.totals).toEqual({ one_time: "₪2,059.32", recurring: "₪76.27/month" });
    expect(JSON.stringify(q.totals)).not.toMatch(VAT_WORDS);
    expect(q.vat).toMatchObject({ amounts_in_totals: "before VAT", rate: "18%", one_time_including_vat: "₪2,430.00", recurring_including_vat: "₪90.00/month", mention: VAT_MENTION });
    expect(q.price_logic).toEqual({
      order: PRICE_LOGIC_ORDER,
      amounts: "before VAT, said with no VAT words",
      unit_prices: ["each fridge sensor: ₪500.00", "each gateway: ₪559.32"],
      quantities: "3 × fridge sensor, 1 × gateway, monitoring plan and Installation",
      totals: ["one-time total: ₪2,059.32", "monthly total: ₪76.27/month"],
    });
    expect(q.next).toBe(
      "lead with the price logic (price_logic, in its order and in your own words), every amount before VAT, with no VAT words unless the buyer asked about VAT; then your reply is the close: offer the order form as the next step, with the delivery from delivery_by; the quote card gives every line",
    );
    expect(q.buyer_sees).toBe("the quote card above your reply: every line, the totals and the valid-until date");
    expect(vatRun.turns[2].text).not.toMatch(VAT_WORDS);
    expect(vatRun.turns[2].text).toContain("₪2,059.32 one time and ₪76.27/month");
  });

  it("the stored result keeps the totals including VAT and the price logic: the buyer who asks gets the VAT total past the figure check", async () => {
    const rows = await rowsOf(vatRun);
    const stored = rows.find((r) => r.name === "create_quote")!.result as { totals: Record<string, string>; price_logic: unknown; price_basis: string };
    expect(stored.totals.total_today_including_vat).toBe("₪2,430.00");
    expect(stored.price_basis).toBe("Prices include VAT 18%.");
    expect(stored.price_logic).toBeDefined();
    expect(vatRun.turns[3].text).toBe("Those amounts are before VAT. Including VAT (18%) it is ₪2,430.00 one time.");
    expect(rows.some((r) => r.name === "reply_figures")).toBe(false);
  });
});

describe("V2 chat: the same objection saved twice in one turn", () => {
  it("the second save (and a later one in the turn) is a no-op that says so; the objection is stored once, one step", async () => {
    expect(twiceRun.turns.map((x) => x.status)).toEqual(["replied"]);
    const [first, second] = lastResults(req(twiceRun, 1, 2));
    expect(first).toHaveProperty("objection_recorded");
    expect(first).toHaveProperty("objection_card");
    expect(second).not.toHaveProperty("objection_recorded");
    expect(second).not.toHaveProperty("objection_card");
    expect(second.objection_already_saved).toBe(OBJECTION_ALREADY_SAVED);
    const [third] = lastResults(req(twiceRun, 1, 3));
    expect(third.objection_already_saved).toBe(OBJECTION_ALREADY_SAVED);
    const state = await readDealState(db, acc, twiceRun.leadId);
    const objections = (state?.objections ?? []) as { play: string; steps: number[]; attempts: number }[];
    expect(objections.filter((o) => o.play === "too_expensive")).toEqual([expect.objectContaining({ steps: [1], attempts: 0 })]);
  });
});
