/**
 * The per-turn "Facts of this conversation" block on a V2 chat after a quote (owner, 14 Dec 2026; P3 of the paid
 * check): on the paid check's seed (a list that includes VAT 18%), every amount is labelled with its basis, and the
 * before-VAT totals equal what create_quote's price_logic said. Scripted model (ScriptedLlm): no paid call.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { users } from "@/db/schema";
import { ScriptedLlm } from "@/lib/agent/llm";
import { saveDraftSalesSettings } from "@/lib/agent/playbook-save";
import { runBuyerTurn } from "@/lib/agent/turn";
import { startTestLabChat } from "@/lib/chat/start";
import type { SalesSettingsInput } from "@/lib/sales-core";
import { createTestDb, type TestDb } from "../helpers/db";
import { deal, lastResults, say, seedLeanAccount, use } from "../helpers/agent-lean";

const LINES = [{ sku: "SNS-200", qty: 1 }, { sku: "GW-10", qty: 1 }, { sku: "PLAN-M", qty: 1 }];
const quoteArgs = { lines: LINES, discount_percent: 0, offer: null, sites: 1, remove_auto_added: null, exception: null, headline: "Fridge monitoring for your restaurant", assumed: null };

describe("the facts block after a quote (V2 chat, P3)", () => {
  let t: Awaited<ReturnType<typeof createTestDb>>;
  let db: TestDb;
  let admin = "";
  let n = 0;
  beforeAll(async () => {
    t = await createTestDb();
    db = t.db;
    [{ id: admin }] = await db.insert(users).values({ clerkId: "facts", email: "facts@x.test", role: "super_admin" }).returning();
  });
  afterAll(async () => t.close());

  /** A quote turn, then "How much is it then?": the facts block that turn read and the quote's price_logic. */
  const run = async (settings: SalesSettingsInput | null) => {
    const acc = await seedLeanAccount(db, admin, `FactsVat${++n}`);
    if (settings) await saveDraftSalesSettings(db, acc, settings);
    const c = (await startTestLabChat(db, acc, admin, { language: "en" }))!;
    const quote = new ScriptedLlm([
      () => ({ content: [use("q1", "update_deal_state", deal(true, { updates: [{ key: "business_type", value: "restaurant", provenance: "buyer" }, { key: "sites", value: "1", provenance: "buyer" }] }))] }),
      () => ({ content: [use("q2", "create_quote", quoteArgs)] }),
      () => ({ content: [say("If this looks right, I can send the order form.")] }),
    ]);
    await runBuyerTurn(db, quote, { accountId: acc, conversationId: c.conversationId, text: "It's a restaurant, one site, one fridge. How much?" });
    const logic = lastResults(quote.requests[2])[0].price_logic as { totals: string[] };
    const next = new ScriptedLlm([() => ({ content: [say("One-time it is ₪1,059.32, and ₪76.27 a month.")] })]);
    const r = await runBuyerTurn(db, next, { accountId: acc, conversationId: c.conversationId, text: "How much is it then?" });
    const block = next.requests[0].system[1].split("## Facts of this conversation\n")[1].split("\n## ")[0].split("\n").filter((l) => l.startsWith("  "));
    return { block, logic, r, requests: next.requests.length };
  };

  it("defaults: no unlabelled amount; the before-VAT totals are price_logic's; restating them passes the figure check", async () => {
    const { block, logic, r, requests } = await run(null);
    const amounts = block.filter((l) => l.includes("₪"));
    expect(amounts).toEqual([
      "  Lines (before VAT): 1 × SNS-200 (fridge sensor), one-time: ₪500.00; 1 × GW-10 (gateway), one-time: ₪559.32; 1 × PLAN-M (monitoring plan), monthly: ₪76.27/month; 1 × SVC-INST (Installation), one-time: ₪0.00.",
      "  Totals (before VAT): today ₪1,059.32; recurring ₪76.27/month.",
      "  Including VAT 18% (only if the buyer asks about VAT): today ₪1,250.00; recurring ₪90.00/month.",
    ]);
    for (const l of amounts) expect(l).toMatch(/^ {2}(Lines \(before VAT\)|Totals \(before VAT\)|Including VAT 18% \(only if the buyer asks about VAT\)):/);
    expect(logic.totals).toContain("the one-time total: ₪1,059.32");
    expect(logic.totals).toContain("the monthly total: ₪76.27 a month");
    expect(r).toMatchObject({ status: "replied" });
    expect(requests).toBe(1);
  });

  it("amounts_said including_vat, mention_vat always: labelled including VAT, the before-VAT line without the bracket", async () => {
    const { block } = await run({ amounts_said: "including_vat", mention_vat: "always" });
    expect(block.filter((l) => l.includes("₪"))).toEqual([
      "  Lines (including VAT): 1 × SNS-200 (fridge sensor), one-time: ₪590.00; 1 × GW-10 (gateway), one-time: ₪660.00; 1 × PLAN-M (monitoring plan), monthly: ₪90.00/month; 1 × SVC-INST (Installation), one-time: ₪0.00.",
      "  Totals (including VAT): today ₪1,250.00; recurring ₪90.00/month.",
      "  Before VAT 18%: today ₪1,059.32; recurring ₪76.27/month.",
    ]);
  });
});
