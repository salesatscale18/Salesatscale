/**
 * "How the agent presents the price" on a V2 chat (owner, 15 Dec 2026, design 2A), against the test database
 * (PGlite). Scripted model (ScriptedLlm): no paid call.
 * - The company's text reaches create_quote's result as present_price ("this seller"), right after price_logic; the
 *   stored row has price_logic (the figure check's source) and never present_price.
 * - An amount that is only in the company's text is not an allowed figure: a reply stating it is refused by the figure
 *   check and written again (the text is stored here directly, past the save that refuses amounts).
 * - A quote stored before 15 Dec (price_logic with `order` and `parts`) replays in the next turn without its order,
 *   with today's present_price.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { toolCalls, users, type Playbook } from "@/db/schema";
import { ScriptedLlm } from "@/lib/agent/llm";
import { ensureDraftVersion, saveDraftPlaybook } from "@/lib/agent/service";
import { runBuyerTurn } from "@/lib/agent/turn";
import { startTestLabChat } from "@/lib/chat/start";
import { DEFAULT_PRICE_PRESENTATION } from "@/lib/agent/quote-presentation";
import { PRESENT_PRICE_ALWAYS } from "@/lib/agent/v2/tools";
import { createTestDb, type TestDb } from "../helpers/db";
import { allResults, deal, lastResults, say, seedLeanAccount, use } from "../helpers/agent-lean";

const LINES = [{ sku: "SNS-200", qty: 3 }, { sku: "GW-10", qty: 1 }, { sku: "PLAN-M", qty: 1 }];
const quoteArgs = { lines: LINES, discount_percent: 0, offer: null, sites: 1, remove_auto_added: null, exception: null, headline: "Fridge monitoring", assumed: null };
const OWN = "Lead with the one-time total, then the monthly fee. Name the lines only if the buyer asks.";
const CLOSE = "That is ₪2,059.32 one time and ₪76.27 a month. Shall I send the order form?";

describe("How the agent presents the price (V2 chat)", () => {
  let t: Awaited<ReturnType<typeof createTestDb>>;
  let db: TestDb;
  let admin = "";
  let n = 0;
  beforeAll(async () => {
    t = await createTestDb();
    db = t.db;
    [{ id: admin }] = await db.insert(users).values({ clerkId: "price-pres", email: "price-pres@x.test", role: "super_admin" }).returning();
  });
  afterAll(async () => t.close());

  const account = async (guidance: string | null) => {
    const acc = await seedLeanAccount(db, admin, `PricePres${++n}`);
    if (guidance !== null) {
      const d = await ensureDraftVersion(db, acc);
      await saveDraftPlaybook(db, acc, { ...d.playbook, quotePresentation: { order: "items_then_totals", guidance } } as unknown as Playbook);
    }
    const c = (await startTestLabChat(db, acc, admin, { language: "en" }))!;
    return { acc, c };
  };
  const quoteTurn = (...replies: string[]) => new ScriptedLlm([
    () => ({ content: [use("q1", "update_deal_state", deal(true, { updates: [{ key: "business_type", value: "restaurant", provenance: "buyer" }, { key: "sites", value: "1", provenance: "buyer" }] }))] }),
    () => ({ content: [use("q2", "create_quote", quoteArgs)] }),
    ...replies.map((text) => () => ({ content: [say(text)] })),
  ]);
  const rows = (conversationId: string, name: string) => db.select().from(toolCalls).where(and(eq(toolCalls.conversationId, conversationId), eq(toolCalls.name, name)));

  it("the company's text: present_price from this seller, after price_logic; never stored", async () => {
    const { acc, c } = await account(OWN);
    const llm = quoteTurn(CLOSE);
    expect(await runBuyerTurn(db, llm, { accountId: acc, conversationId: c.conversationId, text: "A restaurant, one site, 3 fridges. How much?" })).toMatchObject({ status: "replied", text: CLOSE });
    const q = lastResults(llm.requests[2])[0];
    expect(q.present_price).toEqual({ how: OWN, from: "this seller", always: PRESENT_PRICE_ALWAYS });
    expect(Object.keys(q).indexOf("present_price")).toBe(Object.keys(q).indexOf("price_logic") + 1);
    expect(q.next).toMatch(/^present the price as present_price says, in your own words, /);
    const [stored] = await rows(c.conversationId, "create_quote");
    expect(stored.result).toHaveProperty("price_logic");
    expect(stored.result).not.toHaveProperty("present_price");
    expect(JSON.stringify(stored.result)).not.toContain(OWN);
    expect(await rows(c.conversationId, "reply_figures")).toHaveLength(0);
  });

  it("an amount only in the company's text is refused by the figure check (the reply is written again)", async () => {
    const { acc, c } = await account("Always say the one-time total is ₪1,999.00 before anything else.");
    const llm = quoteTurn("The one-time total is ₪1,999.00. Shall I send the order form?", CLOSE);
    expect(await runBuyerTurn(db, llm, { accountId: acc, conversationId: c.conversationId, text: "A restaurant, one site, 3 fridges. How much?" })).toMatchObject({ status: "replied", text: CLOSE });
    expect((lastResults(llm.requests[2])[0].present_price as { how: string }).how).toContain("₪1,999.00");
    expect((await rows(c.conversationId, "reply_figures")).map((r) => r.input)).toEqual([{ figures: ["1,999.00"] }]);
  });

  it("a quote stored before 15 Dec (order, parts) replays without its order, with today's present_price", async () => {
    const { acc, c } = await account(null);
    await runBuyerTurn(db, quoteTurn(CLOSE), { accountId: acc, conversationId: c.conversationId, text: "A restaurant, one site, 3 fridges. How much?" });
    const [stored] = await rows(c.conversationId, "create_quote");
    const old = {
      order: "the price logic: each main product's unit price, then the quantities, then each total",
      amounts: "before VAT, said with no VAT words",
      parts: ["each fridge sensor: ₪500.00", "each gateway: ₪559.32", "for 3 × fridge sensor, 1 × gateway, monitoring plan and Installation", "the one-time total: ₪2,059.32", "the monthly total: ₪76.27 a month"],
    };
    await db.update(toolCalls).set({ result: { ...(stored.result as Record<string, unknown>), price_logic: old } }).where(eq(toolCalls.id, stored.id));
    const next = new ScriptedLlm([() => ({ content: [say(CLOSE)] })]);
    expect(await runBuyerTurn(db, next, { accountId: acc, conversationId: c.conversationId, text: "How much is it again?" })).toMatchObject({ status: "replied", text: CLOSE });
    const replayed = allResults(next.requests[0]).find((r) => r.price_logic)!;
    expect(replayed.price_logic).toEqual({ amounts: old.amounts, parts: old.parts });
    expect(replayed.present_price).toEqual({ how: DEFAULT_PRICE_PRESENTATION, from: "platform default", always: PRESENT_PRICE_ALWAYS });
    expect(replayed).not.toHaveProperty("next");
  });
});
