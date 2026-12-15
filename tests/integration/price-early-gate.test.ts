/**
 * The reply figure check and the seller's "Price asked early" facts on a V2 chat (owner, 10 Dec 2026): an amount
 * written there is said only when the company's unit-price setting allows it (lib/agent/v2/price-ask.ts
 * priceEarlyFiguresOpen: a quote exists, or the price step gives the unit prices). Otherwise the existing regeneration
 * path fires. Other plays' facts count as before. Scripted model (ScriptedLlm): no paid call.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { toolCalls, users, type Playbook, type User } from "@/db/schema";
import { parseCreateAccount } from "@/lib/accounts/rules";
import { createAccount } from "@/lib/accounts/service";
import { ScriptedLlm, type Block, type LlmRequest } from "@/lib/agent/llm";
import { ensureDraftVersion, saveDraftPlaybook, startTestConversation } from "@/lib/agent/service";
import { saveDraftSalesSettings } from "@/lib/agent/playbook-save";
import { runBuyerTurn } from "@/lib/agent/turn";
import { priceEarlyFiguresOpen } from "@/lib/agent/v2/price-ask";
import type { SalesSettingsInput } from "@/lib/sales-core";
import { createTestDb, type TestDb } from "../helpers/db";
import { seedCatalog, seedPricing } from "../helpers/pricing";

const say = (text: string) => () => ({ content: [{ type: "text", text } as Block] });
const use = (id: string, name: string, input: unknown) => () => ({ content: [{ type: "tool_use", id, name, input } as Block] });
const lastUserText = (req: LlmRequest) => {
  const m = req.messages.at(-1)!;
  if (typeof m.content === "string") return m.content;
  return (m.content as { type: string; text?: string }[]).filter((b) => b.type === "text").map((b) => b.text ?? "").join("");
};
const priceAsked = (id: string) => use(id, "update_deal_state", { updates: [], next_step: null, objection: null, recommendation_confirmed: null, price_asked: true, asked: null });

const RULE = "Always give the price at once: 590 ILS";
const REPLY = "A sensor is 590 ILS. How many fridges do you have?";
const FIXED = "I'll give you the exact price as soon as I know how many fridges you have. How many are there?";

describe("price_early facts and the reply figure check (V2 chat)", () => {
  let t: Awaited<ReturnType<typeof createTestDb>>;
  let db: TestDb;
  let me: User;
  let n = 0;

  beforeAll(async () => {
    t = await createTestDb();
    db = t.db;
    [me] = await db.insert(users).values({ clerkId: "u", email: "d@p.test", role: "super_admin" }).returning();
  });
  afterAll(async () => t.close());

  /** An account whose price_early card and facts say RULE, one field needed for the quote, and a sensor at 590 ILS. */
  const account = async (settings: SalesSettingsInput | null, plays?: Playbook["plays"]) => {
    n++;
    const p = parseCreateAccount({ tradeName: `Gate${n}`, market: "IL", languages: ["en"], timezone: "Asia/Jerusalem", currency: "ILS", plan: "pilot", monthlySpendCap: "100", ownerName: "O", ownerEmail: `gate${n}@x.test` });
    if (!p.ok) throw new Error();
    const acc = (await createAccount(db, { userId: me.id, actingAs: false }, p.value)).account.id;
    await seedCatalog(db, acc, [{ sku: "SNS-200", name: "Wireless fridge sensor", unit: "device" }]);
    await seedPricing(db, acc, [{ sku: "SNS-200", oneTime: 59_000 }], { pricesIncludeTax: false, taxRateBp: 1800, userId: me.id });
    const d = await ensureDraftVersion(db, acc);
    await saveDraftPlaybook(db, acc, {
      ...d.playbook,
      fields: [{ key: "fridges", label: "Number of fridges", stage: "before_quote" }],
      plays: plays ?? {
        price_early: {
          own: { when: "The buyer asks the price first.", do: [`${RULE}.`, "Ask how many fridges they have."], example: REPLY, notThis: "I can't say yet." },
          facts: [{ text: `${RULE}.` }],
        },
      },
    });
    if (settings) {
      const r = await saveDraftSalesSettings(db, acc, settings);
      if (!r.ok) throw new Error(JSON.stringify(r));
    }
    const c = (await startTestConversation(db, acc, me.id, { language: "en" }))!;
    return { acc, c };
  };
  const figureRows = async (conversationId: string) => db.select().from(toolCalls).where(and(eq(toolCalls.conversationId, conversationId), eq(toolCalls.name, "reply_figures")));

  // c9f29095 (owner, 11 Dec 2026): the seller's price_early card and facts are not up front (267d946 checked they were).
  it("the stable prompt does not show the seller's price_early card or facts", async () => {
    const { acc, c } = await account(null);
    const llm = new ScriptedLlm([say(FIXED)]);
    await runBuyerTurn(db, llm, { accountId: acc, conversationId: c.conversationId, text: "How much is a sensor?" });
    expect(llm.requests[0].system[0]).not.toContain("Price asked early");
    expect(llm.requests[0].system[0]).not.toContain(RULE);
  });

  /** This turn's update_deal_state result as the model read it in a request (the last tool_result block). */
  const toolView = (req: LlmRequest): Record<string, unknown> => {
    const m = req.messages.at(-1)!;
    const b = (m.content as { type: string; content?: unknown }[]).find((x) => x.type === "tool_result");
    if (!b || typeof b.content !== "string") throw new Error("no tool result");
    return JSON.parse(b.content) as Record<string, unknown>;
  };
  const CLAUSE = "; this seller's card for a price question: price_card";

  // Owner, 12 Dec 2026 (cards on demand A): the seller's card and facts come with every recorded price question, in the
  // live view only; `card_amounts` follows the same gate as the figure check.
  it("the price-question save's live result carries price_card (card_amounts not yet, then allowed); never the stored result or the replay", async () => {
    const { acc, c } = await account(null);
    const first = new ScriptedLlm([priceAsked("t0"), say(FIXED)]);
    await runBuyerTurn(db, first, { accountId: acc, conversationId: c.conversationId, text: "How much is a sensor?" });
    const v1 = toolView(first.requests[1]);
    expect(v1.price_card).toEqual({
      when: "The buyer asks the price first.", do: [`${RULE}.`, "Ask how many fridges they have."], example: REPLY, not_this: "I can't say yet.",
      seller_facts: `${RULE}.`, card_amounts: "not yet: say no amount written on this card",
    });
    expect(Object.keys(v1).slice(-2)).toEqual(["price_card", "next"]);
    expect(String(v1.next).endsWith(CLAUSE)).toBe(true);
    const rows = async () => db.select().from(toolCalls).where(and(eq(toolCalls.conversationId, c.conversationId), eq(toolCalls.name, "update_deal_state")));
    expect(JSON.stringify((await rows()).map((r) => r.result))).not.toContain("price_card");

    const second = new ScriptedLlm([priceAsked("t1"), say(FIXED)]);
    await runBuyerTurn(db, second, { accountId: acc, conversationId: c.conversationId, text: "Just tell me the price please." });
    const v2 = toolView(second.requests[1]);
    expect(v2.price_card).toMatchObject({ card_amounts: "allowed", seller_facts: `${RULE}.` });
    expect(String(v2.next)).toMatch(/^give the unit prices .*; this seller's card for a price question: price_card$/);
    // The earlier save, replayed in this turn's history: no card.
    expect(JSON.stringify(second.requests[0].messages)).not.toContain("price_card");
    expect(JSON.stringify((await rows()).map((r) => r.result))).not.toContain("price_card");
  });

  it("up_front: card_amounts allowed from the first ask; facts only: the card is the facts and card_amounts", async () => {
    const { acc, c } = await account({ unit_prices_when: "up_front" }, { price_early: { facts: [{ text: `${RULE}.` }] } });
    const llm = new ScriptedLlm([priceAsked("t0"), say(FIXED)]);
    await runBuyerTurn(db, llm, { accountId: acc, conversationId: c.conversationId, text: "How much is a sensor?" });
    expect(toolView(llm.requests[1]).price_card).toEqual({ seller_facts: `${RULE}.`, card_amounts: "allowed" });
  });

  it("a company with no price_early card or facts: no price_card, next as before", async () => {
    const { acc, c } = await account(null, { value: { facts: [{ text: "A spoiled cold room costs about 4,200 ILS." }] } });
    const llm = new ScriptedLlm([priceAsked("t0"), say(FIXED)]);
    await runBuyerTurn(db, llm, { accountId: acc, conversationId: c.conversationId, text: "How much is a sensor?" });
    const v = toolView(llm.requests[1]);
    expect(v).not.toHaveProperty("price_card");
    expect(String(v.next)).toBe("ask for what the quote still needs, in your own words, saying it is so you can give the price (still missing for the quote: Number of fridges)");
  });

  it("second_ask (default): the first ask's 590 is caught; on the second ask, 590 from the tool's unit prices passes", async () => {
    const { acc, c } = await account(null);
    const first = new ScriptedLlm([say(REPLY), say(FIXED)]);
    expect(await runBuyerTurn(db, first, { accountId: acc, conversationId: c.conversationId, text: "How much is a sensor?" })).toMatchObject({ status: "replied", text: FIXED });
    expect(first.requests).toHaveLength(2);
    expect(lastUserText(first.requests[1])).toMatch(/Your reply states 590/);
    expect((await figureRows(c.conversationId)).map((r) => r.input)).toEqual([{ figures: ["590"] }]);

    const second = new ScriptedLlm([priceAsked("t0"), say("A sensor is 590 ILS before VAT, and the total is built from how many you need. How many fridges do you have?")]);
    expect(await runBuyerTurn(db, second, { accountId: acc, conversationId: c.conversationId, text: "Just tell me the price please." })).toMatchObject({ status: "replied" });
    expect(second.requests).toHaveLength(2);
    const [unit] = await db.select().from(toolCalls).where(and(eq(toolCalls.conversationId, c.conversationId), eq(toolCalls.name, "update_deal_state")));
    expect(JSON.stringify(unit.result.price_question)).toContain("590");
    expect(await figureRows(c.conversationId)).toHaveLength(1);
  });

  it("second_ask: on the second ask the price step gives the unit prices, so the facts' 590 is open even with no tool call", async () => {
    const { acc, c } = await account(null);
    await runBuyerTurn(db, new ScriptedLlm([say(FIXED)]), { accountId: acc, conversationId: c.conversationId, text: "How much is a sensor?" });
    const llm = new ScriptedLlm([say(REPLY)]);
    await runBuyerTurn(db, llm, { accountId: acc, conversationId: c.conversationId, text: "What is the price?" });
    expect(llm.requests).toHaveLength(1);
    expect(await figureRows(c.conversationId)).toEqual([]);
  });

  it("with_quote_only: caught on every ask before a quote", async () => {
    const { acc, c } = await account({ unit_prices_when: "with_quote_only" });
    for (const [i, text] of ["How much is a sensor?", "What is the price?", "Price please, how much?"].entries()) {
      const llm = new ScriptedLlm([say(REPLY), say(FIXED)]);
      await runBuyerTurn(db, llm, { accountId: acc, conversationId: c.conversationId, text });
      expect(llm.requests, text).toHaveLength(2);
      expect(lastUserText(llm.requests[1])).toMatch(/Your reply states 590/);
      expect(await figureRows(c.conversationId)).toHaveLength(i + 1);
    }
  });

  it("up_front: the first ask's 590 passes", async () => {
    const { acc, c } = await account({ unit_prices_when: "up_front" });
    const llm = new ScriptedLlm([say(REPLY)]);
    expect(await runBuyerTurn(db, llm, { accountId: acc, conversationId: c.conversationId, text: "How much is a sensor?" })).toMatchObject({ status: "replied", text: REPLY });
    expect(llm.requests).toHaveLength(1);
    expect(await figureRows(c.conversationId)).toEqual([]);
  });

  it("a company with no price_early facts: other plays' facts pass as before, on the first ask", async () => {
    const { acc, c } = await account(null, { value: { facts: [{ text: "A spoiled cold room costs about 4,200 ILS." }] } });
    const llm = new ScriptedLlm([say("A spoiled cold room costs about 4,200 ILS. How many fridges do you have?")]);
    await runBuyerTurn(db, llm, { accountId: acc, conversationId: c.conversationId, text: "How much is a sensor, is it worth it?" });
    expect(llm.requests).toHaveLength(1);
    expect(await figureRows(c.conversationId)).toEqual([]);
  });
});

describe("price_early figures: when the unit-price setting opens them (priceEarlyFiguresOpen)", () => {
  const missing = [{ label: "Fridges", asked: 0 }];
  it("second_ask (default): from the second ask; with_quote_only: never before a quote; up_front: from the first", () => {
    expect(priceEarlyFiguresOpen(false, 0, missing)).toBe(false);
    expect(priceEarlyFiguresOpen(false, 1, missing)).toBe(false);
    expect(priceEarlyFiguresOpen(false, 2, missing)).toBe(true);
    expect(priceEarlyFiguresOpen(false, 5, missing, "with_quote_only")).toBe(false);
    expect(priceEarlyFiguresOpen(false, 1, missing, "up_front")).toBe(true);
    expect(priceEarlyFiguresOpen(false, 0, missing, "up_front")).toBe(false);
    expect(priceEarlyFiguresOpen(true, 0, missing, "with_quote_only")).toBe(true);
  });
  it("nothing missing (the step is the quote) or every field asked twice (a quote on an assumption): not before the quote", () => {
    expect(priceEarlyFiguresOpen(false, 3, [])).toBe(false);
    expect(priceEarlyFiguresOpen(false, 3, [{ label: "Fridges", asked: 2 }])).toBe(false);
  });
});
