/**
 * Chat lean (4 Dec 2026) on a V2 test-lab chat, ScriptedLlm only (no model is ever called): the buyer's price
 * questions counted by the app and the step each opens (ask for what the quote needs, then the unit prices before VAT,
 * then the quote), create_quote's `next`, the "Too expensive" card in the value-first order, and buyer chats on the
 * same V2 prompt since AGENT_PROMPT_V2_CHAT went on (owner "go", 4 Dec 2026).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { conversations, leads, toolCalls, users } from "@/db/schema";
import type { LlmRequest } from "@/lib/agent/llm";
import { startTestLabChat } from "@/lib/chat/start";
import { AGENT_PROMPT_V2_CHAT } from "@/lib/agent/v2/switch";
import { CHAT_PRICE_NEXT } from "@/lib/agent/v2/price-ask";
import { PRICE_ASKED_AGAIN, ruleLine } from "@/lib/sales-core";
import { createTestDb, type TestDb } from "../helpers/db";
import { deal, lastResults, runScenario, SCENARIOS, say, seedLeanAccount, use, type Scenario, type ScenarioRun } from "../helpers/agent-lean";

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let admin: string;

const SMALL = [{ sku: "SNS-200", qty: 3 }, { sku: "GW-10", qty: 1 }, { sku: "PLAN-M", qty: 1 }];
const quoteArgs = { lines: SMALL, discount_percent: 0, offer: null, sites: 1, remove_auto_added: null, exception: null, headline: "Fridge monitoring", assumed: null };

/** The unit price of the first item in the newest price_question of a request. */
const firstUnitPrice = (req: LlmRequest) => {
  const q = lastResults(req).find((r) => r.price_question)?.price_question as { unit_prices?: { items: { price?: string }[] } } | undefined;
  return q?.unit_prices?.items[0]?.price ?? "(none)";
};

/** Three price questions before the quote: ask, unit prices (two saves on one line count once), then the quote. */
const PRICE_ASKS: Scenario = {
  id: "price-asks",
  title: "Price asked again before the quote",
  turns: [
    {
      buyer: "Hi, how much does it cost?",
      rounds: (v2) => [
        () => ({ content: [use("pa-1a", "update_deal_state", deal(v2, { price_asked: true, asked: ["business_type"] }))] }),
        () => ({ content: [say("Happy to give you the price. What kind of business is it for?")] }),
      ],
    },
    {
      buyer: "Just tell me the price please.",
      rounds: (v2) => [
        () => ({ content: [use("pa-2a", "update_deal_state", deal(v2, { price_asked: true })), use("pa-2b", "update_deal_state", deal(v2, { price_asked: true, asked: ["business_type"] }))] }),
        (req) => ({ content: [say(`Sure: a fridge sensor is ${firstUnitPrice(req)} each, plus a gateway per site and a monthly plan. What kind of business is it?`)] }),
      ],
    },
    {
      buyer: "A restaurant, one site, three fridges.",
      rounds: (v2) => [
        () => ({ content: [use("pa-3a", "update_deal_state", deal(v2, { updates: [{ key: "business_type", value: "Restaurant", provenance: "buyer" }, { key: "sites", value: "1", provenance: "buyer" }] }))] }),
        () => ({ content: [use("pa-3b", "create_quote", quoteArgs)] }),
        () => ({ content: [say("Here is your quote. Shall I send the order form?")] }),
      ],
    },
  ],
};

let v2Run: ScenarioRun;
let objectionRun: ScenarioRun;
let buyerRun: ScenarioRun;

beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  [{ id: admin }] = await db.insert(users).values({ clerkId: "chat-lean", email: "chat-lean@x.test", firstName: "Cl", role: "super_admin" }).returning();
  const acc = await seedLeanAccount(db, admin, "Chatlean");
  const v2Chat = async () => (await startTestLabChat(db, acc, admin, { language: "en" }))!;
  v2Run = await runScenario(db, acc, PRICE_ASKS, true, v2Chat);
  objectionRun = await runScenario(db, acc, SCENARIOS.find((s) => s.id === "price-objection-offer")!, true, v2Chat);
  // A buyer's chat (not a test chat, not a test lead): V2 too, with the switch on.
  buyerRun = await runScenario(db, acc, PRICE_ASKS, true, async () => {
    const c = (await startTestLabChat(db, acc, admin, { language: "en" }))!;
    await db.update(conversations).set({ isTest: false, channel: "simulator" }).where(eq(conversations.id, c.conversationId));
    await db.update(leads).set({ isTest: false }).where(eq(leads.id, c.leadId));
    return c;
  });
});
afterAll(async () => t.close());

const req = (r: ScenarioRun, turn: number, round: number) => r.turns[turn - 1].requests[round - 1];

describe("chat lean: the price question steps (V2 test chat)", () => {
  it("every turn replies on the chat lean prompt", () => {
    expect(v2Run.turns.map((x) => x.status)).toEqual(["replied", "replied", "replied"]);
    expect(req(v2Run, 1, 1).system[0]).toContain(ruleLine(PRICE_ASKED_AGAIN));
  });

  it("first question: the per-turn context and the save's result say to ask for what the quote needs", () => {
    expect(req(v2Run, 1, 1).system[1]).toContain("## Price question\nThe buyer asked the price 1 time, this message included (counted by the app). Now: ask for what the quote still needs, in your own words, saying it is so you can give the price (still missing for the quote: Business type, Number of sites).");
    const [saved] = lastResults(req(v2Run, 1, 2));
    expect(saved.price_question).toEqual({ asks: 1, missing: ["Business type", "Number of sites"] });
    expect(saved.next).toBe(CHAT_PRICE_NEXT.ask(["Business type", "Number of sites"]));
  });

  it("second question: unit prices before VAT, once, however many saves; the reply's figure passes the check", async () => {
    expect(req(v2Run, 2, 1).system[1]).toContain("The buyer asked the price 2 times, this message included");
    expect(req(v2Run, 2, 1).system[1]).toContain("Now: give the unit prices");
    const [first, second] = lastResults(req(v2Run, 2, 2));
    for (const r of [first, second]) {
      const q = r.price_question as { asks: number; unit_prices: { items: { item: string; price?: string; fee?: string }[]; vat: string } };
      expect(q.asks).toBe(2);
      // The list includes VAT (18%): ₪590 is ₪500.00 before VAT; the plan's ₪90 a month is ₪76.27.
      expect(q.unit_prices.items).toContainEqual({ item: "fridge sensor", per: "device", price: "₪500.00" });
      expect(q.unit_prices.items).toContainEqual({ item: "monitoring plan", per: "site", fee: "₪76.27/month" });
      expect(r.next).toBe(CHAT_PRICE_NEXT.unitPrices(["Business type", "Number of sites"]));
    }
    expect(v2Run.turns[1].text).toContain("₪500.00");
    // Stored with the call (the figure check read it there): no reply_figures retry.
    const rows = await db.select().from(toolCalls).where(eq(toolCalls.conversationId, v2Run.conversationId));
    expect(rows.some((r) => r.name === "reply_figures")).toBe(false);
    expect(rows.filter((r) => r.name === "update_deal_state" && r.result.price_question)).toHaveLength(3);
  });

  it("the buyer gives what the quote needs: the save points to the quote; the ready quote's next is the close", () => {
    const [saved] = lastResults(req(v2Run, 3, 2));
    expect(saved.price_question).toBeUndefined();
    expect(saved.next).toBe(CHAT_PRICE_NEXT.quote);
    const [quote] = lastResults(req(v2Run, 3, 3));
    expect(quote.status).toBe("ready");
    expect(quote.next).toContain("your reply is the close: offer the order form as the next step");
  });
});

describe("chat lean: \"Too expensive\" in the value-first order", () => {
  it("the card comes with the shared order; the value case (move 2) offers nothing, move 4 holds the smaller step and the trade", () => {
    const [saved] = lastResults(req(objectionRun, 3, 2));
    const card = saved.objection_card as { order: string; steps: { step: number; move: string; when: string }[] };
    expect(card.order).toMatch(/^When the buyer says the price is too high: first find which kind of concern it is\./);
    const move = (n: number) => card.steps.find((s) => s.step === n)!;
    expect(move(2).move).toContain("No smaller step or discount in this move.");
    expect(move(2).when).toBe("Once you know which kind it is, or when the buyer only repeats that it is too expensive.");
    expect(move(4).move).toMatch(/^Only if they still object after the value case/);
    expect(move(4).when).toBe("The buyer still objects after the value case, or asks for a discount or a smaller option, or names a trade. Needs a quote.");
  });
});

describe("chat lean: buyer chats run V2 now that the switch is on", () => {
  it("the switch is on, and a buyer chat reads the V2 prompt, with the price steps", () => {
    expect(AGENT_PROMPT_V2_CHAT).toBe(true);
    expect(buyerRun.turns.map((x) => x.status)).toEqual(["replied", "replied", "replied"]);
    for (const turn of buyerRun.turns) for (const r of turn.requests) {
      expect(r.system[0]).not.toContain("## How the conversation runs");
      expect(r.system[0]).toContain(ruleLine(PRICE_ASKED_AGAIN));
      expect(r.tools.find((x) => x.name === "update_deal_state")!.input_schema).toHaveProperty("properties.done");
    }
    expect(req(buyerRun, 1, 1).system[1]).toContain("## Price question");
    expect(lastResults(req(buyerRun, 1, 2))[0].price_question).toEqual({ asks: 1, missing: ["Business type", "Number of sites"] });
  });
});
