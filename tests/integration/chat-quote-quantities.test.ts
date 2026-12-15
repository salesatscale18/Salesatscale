/**
 * Quantities on a chat quote (design 2B) and "If the buyer does not answer" (design 2C), through the real V2 chat turn
 * and the real tools, against the test database (PGlite). Scripted model (ScriptedLlm): no paid call.
 * - "It's a restaurant, one site." then a quote for 1 sensor is refused (Q1, the app counts the ask); "we have 3
 *   fridges" then 3 passes; the gateway (one per site through the catalog's fit rule) passes on the site count, the
 *   monitoring plan (a service: one per order) at 1.
 * - Two counted asks, then the quote goes out on a stated assumption ("quantity:SNS-200"), listed under
 *   quoted_on_assumption; an assumption before two asks is refused.
 * - A call's context (no chatQuantities) quotes as before: no quantity refusal, no ignored_assumed.
 * - "Must have": the buyer skips the question twice, the quote is refused (M3) and the agent sends the booking card; no
 *   quote is made. With nothing marked the same chat quotes on an assumption, as today.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { messages, quotes, toolCalls, users, type Playbook } from "@/db/schema";
import { ScriptedLlm, type LlmRequest } from "@/lib/agent/llm";
import { ensureDraftVersion, readDealState, saveDraftPlaybook } from "@/lib/agent/service";
import { runBuyerTurn } from "@/lib/agent/turn";
import { runTool } from "@/lib/agent/tools";
import { startTestLabChat } from "@/lib/chat/start";
import { createTestDb, type TestDb } from "../helpers/db";
import { deal, lastResults, say, seedLeanAccount, use } from "../helpers/agent-lean";

const args = (lines: { sku: string; qty: number }[], extra: Record<string, unknown> = {}) => ({
  lines, discount_percent: 0, offer: null, sites: 1, remove_auto_added: null, exception: null, headline: "Fridge monitoring", assumed: null, ...extra,
});
const KNOWN = [{ key: "business_type", value: "Restaurant", provenance: "buyer" as const }, { key: "sites", value: "1", provenance: "buyer" as const }];
const quoteResult = (req: LlmRequest) => lastResults(req).find((r) => r.rule !== undefined || r.quote !== undefined)!;

describe("chat quote quantities and If the buyer does not answer (V2 chat, scripted)", () => {
  let t: Awaited<ReturnType<typeof createTestDb>>;
  let db: TestDb;
  let admin = "";
  let n = 0;
  beforeAll(async () => {
    t = await createTestDb();
    db = t.db;
    [{ id: admin }] = await db.insert(users).values({ clerkId: "qq", email: "qq@x.test", role: "super_admin" }).returning();
  });
  afterAll(async () => t.close());

  const chat = async (mutate?: (p: Playbook) => Playbook) => {
    const acc = await seedLeanAccount(db, admin, `Qq${++n}`);
    if (mutate) {
      const d = await ensureDraftVersion(db, acc);
      await saveDraftPlaybook(db, acc, mutate(d.playbook));
    }
    const c = (await startTestLabChat(db, acc, admin, { language: "en" }))!;
    const turn = (llm: ScriptedLlm, text: string) => runBuyerTurn(db, llm, { accountId: acc, conversationId: c.conversationId, text });
    return { acc, c, turn };
  };

  it("a quantity nobody gave is refused (Q1) and counted; the buyer's number passes; one per site and one per order from the catalog", async () => {
    const { acc, c, turn } = await chat();
    let refusal: Record<string, unknown> = {};
    const t1 = new ScriptedLlm([
      () => ({ content: [use("a1", "update_deal_state", deal(true, { updates: KNOWN }))] }),
      () => ({ content: [use("a2", "create_quote", args([{ sku: "SNS-200", qty: 1 }, { sku: "GW-10", qty: 1 }, { sku: "PLAN-M", qty: 1 }]))] }),
      (req) => { refusal = quoteResult(req); return { content: [say("How many fridges do you have? Then I can give the exact price.")] }; },
    ]);
    expect(await turn(t1, "It's a restaurant, one site.")).toMatchObject({ status: "replied" });
    expect(refusal).toEqual({
      ok: false, refused: true, rule: "Quantity not given", items: ["fridge sensor"],
      next: "ask how many, in your own words, saying it is so you can give the exact price (the buyer has not said how many: fridge sensor)",
    });
    expect((await readDealState(db, acc, c.leadId))?.fields["_qty_asked_SNS-200"]?.value).toBe("1");
    // The step's question count does not move (a reserved key of its own).
    expect((await readDealState(db, acc, c.leadId))?.fields["_asked_SNS-200"]).toBeUndefined();

    let ready: Record<string, unknown> = {};
    const t2 = new ScriptedLlm([
      () => ({ content: [use("b1", "create_quote", args([{ sku: "SNS-200", qty: 3 }, { sku: "GW-10", qty: 1 }, { sku: "PLAN-M", qty: 1 }]))] }),
      (req) => { ready = quoteResult(req); return { content: [say("Shall I send the order form?")] }; },
    ]);
    expect(await turn(t2, "We have 3 fridges.")).toMatchObject({ status: "replied" });
    expect(ready).toMatchObject({ ok: true, status: "ready" });
    expect(ready.ignored_assumed).toBeUndefined();
    expect(ready.quoted_on_assumption).toBeUndefined();
  });

  it("every failing line is listed; the plan above 1 needs the buyer's number", async () => {
    const { turn } = await chat();
    let refusal: Record<string, unknown> = {};
    const llm = new ScriptedLlm([
      () => ({ content: [use("c1", "update_deal_state", deal(true, { updates: KNOWN }))] }),
      () => ({ content: [use("c2", "create_quote", args([{ sku: "SNS-200", qty: 4 }, { sku: "GW-10", qty: 1 }, { sku: "PLAN-M", qty: 2 }]))] }),
      (req) => { refusal = quoteResult(req); return { content: [say("How many fridges, and how many plans?")] }; },
    ]);
    await turn(llm, "A restaurant, one site.");
    expect(refusal).toMatchObject({ rule: "Quantity not given", items: ["fridge sensor", "monitoring plan"] });
  });

  it("two counted asks, then a stated assumption; never before two asks", async () => {
    const { acc, c, turn } = await chat();
    const refusals: Record<string, unknown>[] = [];
    const lines = [{ sku: "SNS-200", qty: 3 }, { sku: "GW-10", qty: 1 }, { sku: "PLAN-M", qty: 1 }];
    const ask = (id: string, extra: Record<string, unknown> = {}) => new ScriptedLlm([
      () => ({ content: [use(`${id}1`, "update_deal_state", deal(true, { updates: KNOWN }))] }),
      () => ({ content: [use(`${id}2`, "create_quote", args(lines, extra))] }),
      (req) => { refusals.push(quoteResult(req)); return { content: [say("How many fridges do you have?")] }; },
    ]);
    await turn(ask("d"), "A restaurant, one site.");
    // An assumption after one ask is refused (Q2: ask once more).
    await turn(ask("e", { assumed: [{ key: "quantity:SNS-200", value: "3" }] }), "Not sure.");
    expect(refusals.map((r) => r.next)).toEqual([
      "ask how many, in your own words, saying it is so you can give the exact price (the buyer has not said how many: fridge sensor)",
      "ask once more, in other words, or suggest a number and wait for their yes (the buyer has not said how many, asked once: fridge sensor)",
    ]);
    expect((await readDealState(db, acc, c.leadId))?.fields["_qty_asked_SNS-200"]?.value).toBe("2");
    let made: Record<string, unknown> = {};
    const t3 = new ScriptedLlm([
      () => ({ content: [use("f1", "create_quote", args(lines))] }),
      (req) => { refusals.push(quoteResult(req)); return { content: [use("f2", "create_quote", args(lines, { assumed: [{ key: "quantity:SNS-200", value: "3" }, { key: "colour", value: "white" }] }))] }; },
      (req) => { made = quoteResult(req); return { content: [say("I've quoted for 3 sensors; tell me if that's different.")] }; },
    ]);
    await turn(t3, "No idea really.");
    expect(refusals[2].next).toBe("make the quote on a stated assumption for the quantity (create_quote with assumed [{key: \"quantity:SNS-200\", value}]) and say the assumption in one short clause (the buyer has not said how many, asked twice: fridge sensor)");
    expect(made).toMatchObject({ ok: true, status: "ready", quoted_on_assumption: [{ field: "quantity: fridge sensor", value: "3" }], ignored_assumed: ["colour"] });
    expect(made.next).toContain("say in one short clause what you assumed (quoted_on_assumption)");
    // A later quote on the same assumed number passes without declaring it again.
    let again: Record<string, unknown> = {};
    await turn(new ScriptedLlm([
      () => ({ content: [use("g1", "create_quote", args(lines))] }),
      (req) => { again = quoteResult(req); return { content: [say("Done.")] }; },
    ]), "OK, keep it like that.");
    expect(again).toMatchObject({ ok: true });
  });

  it("calls (no chatQuantities): create_quote quotes as before, byte for byte", async () => {
    const { acc, c } = await chat();
    const d = await ensureDraftVersion(db, acc);
    const ctx = { db, accountId: acc, conversationId: c.conversationId, leadId: c.leadId, playbook: d.playbook, currency: "ILS", callId: "call-1", language: "en" };
    await runTool("update_deal_state", deal(false, { updates: KNOWN }), { ...ctx, callId: "call-0" });
    const r = await runTool("create_quote", args([{ sku: "SNS-200", qty: 1 }, { sku: "GW-10", qty: 1 }], { assumed: [{ key: "colour", value: "white" }] }), ctx);
    expect(r).toMatchObject({ outcome: "ok", result: { ok: true, status: "ready" } });
    expect(r.result.ignored_assumed).toBeUndefined();
    expect(Object.keys((await readDealState(db, acc, c.leadId))!.fields).some((k) => k.startsWith("_qty_"))).toBe(false);
  });

  describe("If the buyer does not answer", () => {
    const mustHaveSites = (p: Playbook): Playbook => ({ ...p, fields: p.fields.map((f) => (f.key === "sites" ? { ...f, ifNoAnswer: "must_have" as const } : f)) });
    /** The buyer skips "Number of sites" twice; then the agent tries to quote. */
    const skipTwice = async (mutate?: (p: Playbook) => Playbook) => {
      const x = await chat(mutate);
      const askSites = (id: string, text: string) => x.turn(new ScriptedLlm([
        () => ({ content: [use(id, "update_deal_state", deal(true, { updates: [{ key: "business_type", value: "Restaurant", provenance: "buyer" }], asked: ["sites"] }))] }),
        () => ({ content: [say("How many sites do you have?")] }),
      ]), text);
      await askSites("h1", "A restaurant. 3 fridges. How much?");
      await askSites("h2", "Just give me a price.");
      return x;
    };

    it("Must have: no quote without it; the agent sends the booking card (M3)", async () => {
      const { acc, c, turn } = await skipTwice(mustHaveSites);
      let refusal: Record<string, unknown> = {};
      const llm = new ScriptedLlm([
        () => ({ content: [use("i1", "create_quote", args([{ sku: "SNS-200", qty: 3 }, { sku: "GW-10", qty: 1 }, { sku: "PLAN-M", qty: 1 }], { assumed: [{ key: "sites", value: "1" }] }))] }),
        (req) => { refusal = quoteResult(req); return { content: [use("i2", "request_callback", { brief: "Wants a price; would not give the number of sites.", time: null })] }; },
        () => ({ content: [say("I can't give an exact price without the number of sites. I've put a booking card in the chat for a short call with our team.")] }),
      ]);
      expect(await turn(llm, "I'd rather not say.")).toMatchObject({ status: "replied" });
      expect(refusal).toEqual({
        ok: false, refused: true, rule: "Must-have field missing", missing: ["Number of sites"],
        next: "no quote without it: say plainly that you cannot give an exact price without it, and offer a call with a member of our team (request_callback), or hand over if this seller's rules say so (must have, asked twice: Number of sites)",
      });
      expect(await db.select().from(quotes).where(eq(quotes.leadId, c.leadId))).toEqual([]);
      const calls = await db.select().from(toolCalls).where(and(eq(toolCalls.accountId, acc), eq(toolCalls.conversationId, c.conversationId), eq(toolCalls.name, "request_callback")));
      expect(calls.map((x) => x.outcome)).toEqual(["ok"]);
      expect((await db.select().from(messages).where(eq(messages.conversationId, c.conversationId))).length).toBeGreaterThan(0);
    });

    it("nothing marked: the same chat quotes on the stated assumption, as today", async () => {
      const { turn } = await skipTwice();
      let made: Record<string, unknown> = {};
      const llm = new ScriptedLlm([
        () => ({ content: [use("j1", "create_quote", args([{ sku: "SNS-200", qty: 3 }, { sku: "GW-10", qty: 1 }, { sku: "PLAN-M", qty: 1 }], { assumed: [{ key: "sites", value: "1" }] }))] }),
        (req) => { made = quoteResult(req); return { content: [say("I've quoted for one site; tell me if that's different.")] }; },
      ]);
      await turn(llm, "I'd rather not say.");
      expect(made).toMatchObject({ ok: true, status: "ready", quoted_on_assumption: [{ field: "Number of sites", value: "1" }] });
    });

    it("calls read the must-have refusal as data only (no sentence), and only when a field is marked", async () => {
      const { acc, c } = await skipTwice(mustHaveSites);
      const d = await ensureDraftVersion(db, acc);
      const r = await runTool("create_quote", args([{ sku: "SNS-200", qty: 3 }], { assumed: [{ key: "sites", value: "1" }] }), {
        db, accountId: acc, conversationId: c.conversationId, leadId: c.leadId, playbook: d.playbook, currency: "ILS", callId: "call-m", language: "en",
      });
      expect(r).toEqual({ outcome: "refused", rule: "Must-have field missing", result: { ok: false, refused: true, rule: "Must-have field missing", missing: ["Number of sites"] } });
    });
  });
});
