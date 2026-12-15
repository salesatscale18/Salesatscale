/**
 * One price gate on a V2 chat (owner, 14 Dec 2026; P1 of the paid check of 14 Dec): with the unit-price setting
 * "when asked again" (the default), the buyer's FIRST price question while the quote still needs something opens no
 * unit price anywhere: the stage's price line, the lookups (search_catalog, check_fit) and the price card all follow
 * the price step (lib/agent/v2/price-ask.ts pricesHeldByAsk / chatPriceStep), and a reply that states the unit price
 * anyway is refused by the figure check like any figure no tool gave. From the second ask, with `up_front`, and with
 * `with_quote_only`: as before. A tool context without the chat's price count (a call turn, the old chat path) keeps
 * today's gate. Scripted model (ScriptedLlm), the paid check's seed (seedLeanAccount): no paid call.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { toolCalls, users, type Playbook } from "@/db/schema";
import { ScriptedLlm, type LlmRequest } from "@/lib/agent/llm";
import { ensureDraftVersion, saveDraftPlaybook } from "@/lib/agent/service";
import { saveDraftSalesSettings } from "@/lib/agent/playbook-save";
import { runBuyerTurn } from "@/lib/agent/turn";
import { runTool } from "@/lib/agent/tools";
import { startTestLabChat } from "@/lib/chat/start";
import { PRICES_WITH_QUOTE_LINE } from "@/lib/agent/v2/stage";
import { pricesHeldByAsk } from "@/lib/agent/v2/price-ask";
import { defaultPlaybook } from "@/lib/agent/playbook";
import { NO_STAGE_FACTS } from "@/lib/agent/core/stage";
import { PRICE_ASKED_KEY, RECOMMENDATION_CONFIRMED_KEY } from "@/lib/agent/core/facts";
import type { SalesSettingsInput } from "@/lib/sales-core";
import { createTestDb, type TestDb } from "../helpers/db";
import { deal, lastResults, say, seedLeanAccount, use } from "../helpers/agent-lean";

const NOT_YET = "Prices: not yet (the buyer asked once: ask for what the quote needs first; lookups give unit prices if they ask again, and the quote gives the exact price).";
const ALLOWED = "Prices: allowed (from the tools).";
const WITHHELD = "withheld until the buyer asks the price again or the quote is made";
const CARD_NOT_YET = "not yet: say no amount written on this card";
const PLAYS: Playbook["plays"] = { price_early: { facts: [{ text: "A sensor is 590 ILS before VAT." }] } };
const SAYS_500 = "A fridge sensor is ₪500 each, one-time. What kind of business is it, and how many sites?";
const ASKS = "Happy to give you the price. What kind of business is it, and how many sites?";

/** One turn: update_deal_state(price_asked; `asked` on the first), search_catalog, check_fit, then the replies given. */
const priceTurn = (p: string, replies: string[], asked = p !== "s") => new ScriptedLlm([
  () => ({ content: [use(`${p}a`, "update_deal_state", deal(true, { price_asked: true, ...(asked ? { asked: ["business_type", "sites"] } : {}) }))] }),
  () => ({ content: [use(`${p}b`, "search_catalog", { query: "sensor" })] }),
  () => ({ content: [use(`${p}c`, "check_fit", { lines: [{ sku: "SNS-200", qty: 1 }, { sku: "GW-10", qty: 1 }], sites: 1 })] }),
  ...replies.map((r) => () => ({ content: [say(r)] })),
]);
const one = (req: LlmRequest) => lastResults(req)[0];

describe("one price gate on a V2 chat (P1)", () => {
  let t: Awaited<ReturnType<typeof createTestDb>>;
  let db: TestDb;
  let admin = "";
  let n = 0;
  beforeAll(async () => {
    t = await createTestDb();
    db = t.db;
    [{ id: admin }] = await db.insert(users).values({ clerkId: "gate", email: "gate@x.test", role: "super_admin" }).returning();
  });
  afterAll(async () => t.close());

  const account = async (settings: SalesSettingsInput | null) => {
    const acc = await seedLeanAccount(db, admin, `PriceGate${++n}`);
    const d = await ensureDraftVersion(db, acc);
    await saveDraftPlaybook(db, acc, { ...d.playbook, plays: PLAYS });
    if (settings) {
      const r = await saveDraftSalesSettings(db, acc, settings);
      if (!r.ok) throw new Error(JSON.stringify(r));
    }
    const c = (await startTestLabChat(db, acc, admin, { language: "en" }))!;
    return { acc, c };
  };
  const figureRows = (conversationId: string) => db.select().from(toolCalls).where(and(eq(toolCalls.conversationId, conversationId), eq(toolCalls.name, "reply_figures")));

  it("second_ask (default): the first ask holds every unit price back, and a reply stating one is refused; the second ask opens them", async () => {
    const { acc, c } = await account(null);
    const first = priceTurn("f", [SAYS_500, ASKS]);
    expect(await runBuyerTurn(db, first, { accountId: acc, conversationId: c.conversationId, text: "Hi, how much does a sensor cost?" })).toMatchObject({ status: "replied", text: ASKS });
    const saved = one(first.requests[1]);
    expect(saved.stage).toContain(NOT_YET);
    expect(saved.stage).not.toContain(ALLOWED);
    expect(saved.price_question).toEqual({ asks: 1, missing: ["Business type", "Number of sites"] });
    expect(saved.price_card).toEqual({ seller_facts: "A sensor is 590 ILS before VAT.", card_amounts: CARD_NOT_YET });
    const search = one(first.requests[2]);
    expect(search.prices).toBe(WITHHELD);
    expect(JSON.stringify(search)).not.toMatch(/₪|one_time_price|vat/);
    const fit = one(first.requests[3]);
    expect(fit.prices).toBe(WITHHELD);
    expect(JSON.stringify(fit)).not.toMatch(/₪|totals/);
    // The figure check: ₪500 came from no tool of the turn (the lookup withheld it), so the reply is written again.
    expect(first.requests).toHaveLength(5);
    expect((await figureRows(c.conversationId)).map((r) => r.input)).toEqual([{ figures: ["500"] }]);

    const second = priceTurn("s", [SAYS_500]);
    expect(await runBuyerTurn(db, second, { accountId: acc, conversationId: c.conversationId, text: "Just tell me the price please." })).toMatchObject({ status: "replied", text: SAYS_500 });
    const saved2 = one(second.requests[1]);
    expect(saved2.stage).toContain(ALLOWED);
    expect(saved2.stage).not.toContain("Prices: not yet");
    expect(JSON.stringify(saved2.price_question)).toContain("₪500.00");
    expect(saved2.price_card).toEqual({ seller_facts: "A sensor is 590 ILS before VAT.", card_amounts: "allowed" });
    const search2 = one(second.requests[2]);
    expect(search2).not.toHaveProperty("prices");
    expect((search2.items as { one_time_price?: string }[])[0].one_time_price).toBe("₪500.00");
    expect(one(second.requests[3]).totals).toBeDefined();
    expect(second.requests).toHaveLength(4);
    expect(await figureRows(c.conversationId)).toHaveLength(1);
  });

  it("the next turn's per-turn stage reads the same gate while the buyer has not asked again", async () => {
    const { acc, c } = await account(null);
    await runBuyerTurn(db, priceTurn("f", [ASKS]), { accountId: acc, conversationId: c.conversationId, text: "Hi, how much does a sensor cost?" });
    const llm = new ScriptedLlm([() => ({ content: [say("Thanks. How many sites is it for?")] })]);
    await runBuyerTurn(db, llm, { accountId: acc, conversationId: c.conversationId, text: "We are a restaurant." });
    expect(llm.requests[0].system[1]).toContain(NOT_YET);
  });

  it("up_front: the first ask opens the unit prices (stage, lookups, card), as before", async () => {
    const { acc, c } = await account({ unit_prices_when: "up_front" });
    const llm = priceTurn("u", [SAYS_500]);
    await runBuyerTurn(db, llm, { accountId: acc, conversationId: c.conversationId, text: "Hi, how much does a sensor cost?" });
    const saved = one(llm.requests[1]);
    expect(saved.stage).toContain(ALLOWED);
    expect(saved.price_card).toMatchObject({ card_amounts: "allowed" });
    expect((one(llm.requests[2]).items as { one_time_price?: string }[])[0].one_time_price).toBe("₪500.00");
    expect(llm.requests).toHaveLength(4);
  });

  it("with_quote_only: unchanged (only with the quote)", async () => {
    const { acc, c } = await account({ unit_prices_when: "with_quote_only" });
    const llm = priceTurn("w", [ASKS]);
    await runBuyerTurn(db, llm, { accountId: acc, conversationId: c.conversationId, text: "Hi, how much does a sensor cost?" });
    expect(one(llm.requests[1]).stage).toContain(PRICES_WITH_QUOTE_LINE);
    expect(one(llm.requests[2]).prices).toBe("given only with the quote (create_quote)");
    expect(one(llm.requests[3]).prices).toBe("given only with the quote (create_quote)");
  });

  it("a tool context without the chat's price count (a call turn, the old chat path) keeps today's gate: price_asked opens prices", async () => {
    const { acc, c } = await account(null);
    await runBuyerTurn(db, priceTurn("f", [ASKS]), { accountId: acc, conversationId: c.conversationId, text: "Hi, how much does a sensor cost?" });
    const d = await ensureDraftVersion(db, acc);
    const r = await runTool("search_catalog", { query: "sensor" }, {
      db, accountId: acc, conversationId: c.conversationId, leadId: c.leadId, playbook: d.playbook, currency: "ILS", callId: "call-x",
    });
    expect((r.result.items as { one_time_price?: string }[])[0].one_time_price).toBe("₪590.00");
    expect(r.result).not.toHaveProperty("prices");
  });
});

describe("pricesHeldByAsk (pure): a recorded price question alone, before the price step opens the unit prices", () => {
  const pb = defaultPlaybook("Polar", 500);
  const v = (value: string) => ({ value, provenance: "buyer" as const, updatedAt: "2026-12-01T00:00:00Z" });
  const input = (fields: Record<string, ReturnType<typeof v>>, quote: "none" | "ready" = "none") =>
    ({ ...NO_STAGE_FACTS, quote, playbook: pb, fields, objections: null, agentMessages: 1 });
  const asked = { [PRICE_ASKED_KEY]: v("yes") };
  it("held: second_ask (absent or named), one ask, something missing", () => {
    expect(pricesHeldByAsk(input(asked), 1)).toBe(true);
    expect(pricesHeldByAsk(input(asked), 0)).toBe(true);
    expect(pricesHeldByAsk(input(asked), 1, "second_ask")).toBe(true);
  });
  it("not held: no recorded ask, a second ask, up_front, with_quote_only (its own rule), nothing missing, a quote, a confirmed recommendation, every field asked twice", () => {
    expect(pricesHeldByAsk(input({}), 1)).toBe(false);
    expect(pricesHeldByAsk(input(asked), 2)).toBe(false);
    expect(pricesHeldByAsk(input(asked), 1, "up_front")).toBe(false);
    expect(pricesHeldByAsk(input(asked), 1, "with_quote_only")).toBe(false);
    expect(pricesHeldByAsk(input({ ...asked, business_type: v("Cafe"), sites: v("1") }), 1)).toBe(false);
    expect(pricesHeldByAsk(input(asked, "ready"), 1)).toBe(false);
    expect(pricesHeldByAsk(input({ ...asked, [RECOMMENDATION_CONFIRMED_KEY]: v("yes") }), 1)).toBe(false);
    expect(pricesHeldByAsk(input({ ...asked, _asked_business_type: v("2"), _asked_sites: v("2") }), 1)).toBe(false);
  });
});
