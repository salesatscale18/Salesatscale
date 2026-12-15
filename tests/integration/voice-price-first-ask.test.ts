/**
 * On a lean voice call, what the model receives when the buyer asks the price ONCE before any quote exists, by the
 * sales setting `unit_prices_when` (lib/sales-core/settings.ts: up_front, second_ask (default), with_quote_only).
 * Started as a probe (15 Dec 2026); the Open step's prices line is the before-quote one since (owner-approved).
 *
 * Findings it pins:
 * - search_catalog / check_fit: lib/agent/tools.ts pricesOpen opens prices as soon as `_price_asked` is recorded
 *   (core/facts.ts pricesAllowed; no chatPriceAsks on a call), so the TOOL's own result carries amounts on the first
 *   ask; the engine's call shaping (lib/voice/engine.ts searchForCall / fitForCall) strips every amount before the
 *   model sees it, on every ask and every setting.
 * - update_deal_state's price_question carries unit prices only from the ask the setting opens them on.
 * - check_offer: refused, no quote yet.
 * - A price question before any agent line (1 Open): the stage block's prices line is the before-quote one for the
 *   setting (lib/voice-guarded/quote-flow.ts beforeQuotePrices), not the core's "Prices: allowed".
 * Polar demo seed, the guarded engine, PGlite and a scripted realtime model (ParityModel): no paid call.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { agentVersions, users, type User } from "@/db/schema";
import { runTool, type ToolContext } from "@/lib/agent/tools";
import { SEARCH_PRICES_FOR_CALL, FIT_PRICES_FOR_CALL } from "@/lib/voice/engine";
import { PRICE_NEXT, PRICE_NOTE_HEAD } from "@/lib/voice-guarded/price-question";
import { PRICES_ALLOWED_LINE } from "@/lib/voice-guarded/quote-flow";
import type { UnitPricesWhen } from "@/lib/sales-core";
import { createTestDb, type TestDb } from "../helpers/db";
import { liveVersion, parityCall, parityConversation } from "../helpers/voice-parity";

const GEMINI = "google/gemini-3.8-live";
const GPT = "openai/gpt-realtime-2.1";
/** Any money figure as the tools or the spoken unit prices write it. */
const MONEY = /₪|shekel|\bILS\b/;
const MISSING = ["Number of sites", "Number of fridges and freezers"];
/** The before-quote prices line a lean call's stage block has, by `unit_prices_when` (Understand's, and Open's since 15 Dec 2026). */
const OPEN_PRICES_LINE: Record<UnitPricesWhen, string> = {
  second_ask: "Prices: totals only from create_quote; before it, only the unit prices update_deal_state gives after a second price question.",
  up_front: "Prices: totals only from create_quote; before it, only the unit prices update_deal_state gives for a price question.",
  with_quote_only: "Prices: only from create_quote. State no price and no total before the quote is made.",
};

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let admin: User;
let acc: string;
let versionId: string;
let basePlaybook: object;

beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  [admin] = await db.insert(users).values({ clerkId: "c_pfa", email: "pfa@platform.test", role: "super_admin" }).returning();
  const { createDemoAccount } = await import("@/lib/demo/seed");
  const a = await createDemoAccount(db, admin, { name: "Polar Demo", ownerEmail: "owner-pfa@platform.test", now: new Date(Date.UTC(2026, 10, 26, 8, 0, 0)) });
  if (!a.ok) throw new Error("refused");
  acc = a.summary.accountId;
  const v = await liveVersion(db, acc);
  versionId = v.id;
  basePlaybook = v.playbook as object;
}, 180_000);
afterAll(async () => t.close());

const save = { updates: [], next_step: null, objection: null, recommendation_confirmed: null, price_asked: true, asked: null };

/** A lean test call on the published version with `unit_prices_when` set (the clock pinned by parityCall). */
async function callWith(when: UnitPricesWhen, modelId = GEMINI) {
  await db.update(agentVersions).set({ playbook: { ...basePlaybook, settings: { unit_prices_when: when } } as never }).where(eq(agentVersions.id, versionId));
  const conv = await parityConversation(db, acc, admin, { versionId, language: "en", buyer: false });
  const c = await parityCall(db, conv.sessionId, modelId, "scripted");
  // The engine's settings line names only values off the default (second_ask is the default).
  if (when !== "second_ask") expect(c.logs.some((l) => l.includes(`sales settings: unit_prices_when=${when}`))).toBe(true);
  // The tool context the engine runs lib/agent/tools.ts with (the tool's own result, before the call's shaping).
  const raw = async (name: string, args: unknown) =>
    (await runTool(name, args, (c.engine as unknown as { toolCtx: (id: string, memo: object) => ToolContext }).toolCtx(`raw-${name}`, {}))).result;
  return { c, raw };
}

/** The first ask: the opener spoken, the buyer asks the price once, the model saves it, then looks up and checks. */
async function firstAsk(when: UnitPricesWhen) {
  const { c, raw } = await callWith(when);
  await c.agentSays("Hi, this is the automated assistant of Polar Demo; calls may be recorded. How do you check fridge temperatures today?");
  await c.buyerSays("Hi. How much do your fridge sensors cost?");
  const got = {
    update_deal_state: (await c.tool("update_deal_state", save))!,
    search_catalog: (await c.tool("search_catalog", { query: "" }))!,
    check_fit: (await c.tool("check_fit", { lines: [{ sku: "SNS-200", qty: 2 }], sites: 1 }))!,
    check_offer: (await c.tool("check_offer", { quote: "Q-1" }))!,
  };
  const facts = (name: keyof typeof got) => got[name].facts as Record<string, unknown>;
  return { c, raw, got, facts, notes: [...c.conn().notes] };
}

/** The second ask (no information given in between) after firstAsk. */
async function secondAsk(c: Awaited<ReturnType<typeof callWith>>["c"]) {
  await c.agentSays("Happy to help with that. How many sites do you have?");
  await c.buyerSays("Just tell me the price please, how much is it?");
  const update = (await c.tool("update_deal_state", save))!;
  const search = (await c.tool("search_catalog", { query: "" }))!;
  return { update: update.facts as Record<string, unknown>, updateNext: update.next, search: search.facts as Record<string, unknown> };
}

describe("unit_prices_when second_ask (the default): the buyer asks the price ONCE, no quote", () => {
  it("search_catalog: the tool itself opens the prices on the recorded ask, the model gets none (call shaping)", async () => {
    const { c, raw, facts, got } = await firstAsk("second_ask");
    // lib/agent/tools.ts on its own: pricesOpen = pricesAllowed(_price_asked) → amounts in the result.
    const own = await raw("search_catalog", { query: "" });
    expect(own).toMatchObject({ ok: true, currency: "ILS", prices_include_tax: false });
    expect((own.items as Record<string, unknown>[]).find((i) => i.sku === "SNS-200")).toMatchObject({ one_time_price: "₪590.00", volume_prices: ["one-time from 10: ₪550.00"] });
    // What the model received: no item amounts, no currency, no basis; the call's prices line instead.
    expect(facts("search_catalog")).toMatchObject({ ok: true, prices: SEARCH_PRICES_FOR_CALL, stage: "unchanged: 2 Understand" });
    expect(facts("search_catalog")).not.toHaveProperty("currency");
    expect(facts("search_catalog")).not.toHaveProperty("price_basis");
    for (const item of facts("search_catalog").items as Record<string, unknown>[]) {
      for (const k of ["one_time_price", "recurring_price", "volume_prices", "priced_by_seller_from_qty"]) expect(item).not.toHaveProperty(k);
    }
    expect(JSON.stringify(got.search_catalog)).not.toMatch(MONEY);
    await c.end();
  });

  it("check_fit: the tool's own result has totals, the model gets none; check_offer is refused (no quote)", async () => {
    const { c, raw, facts, got } = await firstAsk("second_ask");
    const own = await raw("check_fit", { lines: [{ sku: "SNS-200", qty: 2 }], sites: 1 });
    expect(JSON.stringify(own)).toMatch(MONEY);
    expect(facts("check_fit")).toMatchObject({ prices: FIT_PRICES_FOR_CALL, lines: [{ sku: "SNS-200", qty: 2, charge: "one-time" }] });
    expect(facts("check_fit")).not.toHaveProperty("totals");
    expect(facts("check_fit")).not.toHaveProperty("price_basis");
    expect(JSON.stringify(got.check_fit)).not.toMatch(MONEY);
    expect(got.check_offer).toEqual({ facts: { ok: false, refused: true, rule: "Quote not found for this buyer", stage: "unchanged: 2 Understand" }, next: ["create_quote first, without a discount"] });
    await c.end();
  });

  it("update_deal_state: price_question asks 1 with what is missing, no unit_prices; the stage block and next say ask first", async () => {
    const { c, facts, got, notes } = await firstAsk("second_ask");
    expect(facts("update_deal_state").price_question).toEqual({ asks: 1, missing: MISSING });
    expect(got.update_deal_state.next).toEqual([PRICE_NEXT.ask(MISSING), "continue the conversation"]);
    const stage = String(facts("update_deal_state").stage).split("\n");
    expect(stage[0]).toBe("## Stage now: 2 Understand");
    expect(stage).toContain("Do: as \"Price before the quote\" says: ask only what the quote still needs, or call create_quote.");
    expect(stage).toContain("Prices: totals only from create_quote; before it, only the unit prices update_deal_state gives after a second price question.");
    expect(JSON.stringify(got)).not.toMatch(MONEY);
    // The save carried the question: no separate note.
    expect(notes).toEqual([]);
    await c.end();
  });

  it("the second ask: update_deal_state gives the unit prices; search_catalog still none", async () => {
    const { c } = await firstAsk("second_ask");
    const two = await secondAsk(c);
    expect(two.update.price_question).toMatchObject({ asks: 2, unit_prices: { items: expect.arrayContaining([{ item: "wireless fridge sensor", per: "device", price: "five hundred and ninety shekels" }]) } });
    expect(two.updateNext).toEqual([expect.stringMatching(/^give the unit prices as written \(price_question\.unit_prices\)/), "continue the conversation"]);
    expect(two.search).toMatchObject({ prices: SEARCH_PRICES_FOR_CALL });
    expect(JSON.stringify(two.search)).not.toMatch(MONEY);
    await c.end();
  });

  it("GPT, the agent answers without saving: the engine's quiet note carries the ask, with no amounts", async () => {
    const { c } = await callWith("second_ask", GPT);
    await c.agentSays("Hi, this is the automated assistant of Polar Demo; calls may be recorded. How do you check fridge temperatures today?");
    await c.buyerSays("Hi. How much do your fridge sensors cost?");
    await c.agentSays("Sure, how many fridges do you have?");
    const notes = c.conn().notes.filter((n) => n.startsWith(PRICE_NOTE_HEAD));
    expect(notes).toEqual([`${PRICE_NOTE_HEAD} price_question: ${JSON.stringify({ asks: 1, missing: MISSING })}. next: ${PRICE_NEXT.ask(MISSING)})`]);
    await c.end();
  });

  it("edge: a price question recorded before any agent line (stage 1 Open) reads the before-quote prices line", async () => {
    const { c } = await callWith("second_ask");
    await c.buyerSays("Hi. How much do your fridge sensors cost?");
    const r = (await c.tool("update_deal_state", save))!;
    const stage = String((r.facts as Record<string, unknown>).stage).split("\n");
    expect(stage[0]).toBe("## Stage now: 1 Open");
    // Open takes the before-quote prices line too (lib/voice-guarded/quote-flow.ts beforeQuotePrices), as Understand does.
    expect(stage).toContain(OPEN_PRICES_LINE.second_ask);
    expect(stage).not.toContain(PRICES_ALLOWED_LINE);
    expect((r.facts as Record<string, unknown>).price_question).toEqual({ asks: 1, missing: MISSING });
    expect(JSON.stringify(r)).not.toMatch(MONEY);
    await c.end();
  });
});

describe("the other values of unit_prices_when, first ask", () => {
  for (const when of ["up_front", "with_quote_only"] as const) {
    it(`${when}: a price question before any agent line (1 Open) reads that setting's before-quote prices line`, async () => {
      const { c } = await callWith(when);
      await c.buyerSays("Hi. How much do your fridge sensors cost?");
      const r = (await c.tool("update_deal_state", save))!;
      const stage = String((r.facts as Record<string, unknown>).stage).split("\n");
      expect(stage[0]).toBe("## Stage now: 1 Open");
      expect(stage).toContain(OPEN_PRICES_LINE[when]);
      expect(stage).not.toContain(PRICES_ALLOWED_LINE);
      expect(JSON.stringify(r.next)).not.toMatch(MONEY);
      await c.end();
    });
  }

  it("up_front: update_deal_state gives the unit prices on the first ask; search_catalog / check_fit still none", async () => {
    const { c, facts, got } = await firstAsk("up_front");
    expect(facts("update_deal_state").price_question).toMatchObject({ asks: 1, missing: MISSING, unit_prices: { items: expect.arrayContaining([{ item: "wireless fridge sensor", per: "device", price: "five hundred and ninety shekels" }]) } });
    expect(got.update_deal_state.next).toEqual([PRICE_NEXT.unitPrices(MISSING), "continue the conversation"]);
    expect(String(facts("update_deal_state").stage)).toContain("Prices: totals only from create_quote; before it, only the unit prices update_deal_state gives for a price question.");
    expect(facts("search_catalog")).toMatchObject({ prices: SEARCH_PRICES_FOR_CALL });
    expect(facts("check_fit")).toMatchObject({ prices: FIT_PRICES_FOR_CALL });
    expect(JSON.stringify([got.search_catalog, got.check_fit, got.check_offer])).not.toMatch(MONEY);
    await c.end();
  });

  it("with_quote_only: no amounts anywhere, on the first and the second ask; the tool itself withholds too", async () => {
    const { c, raw, facts, got } = await firstAsk("with_quote_only");
    expect(await raw("search_catalog", { query: "" })).toMatchObject({ prices: "given only with the quote (create_quote)" });
    expect(facts("update_deal_state").price_question).toEqual({ asks: 1, missing: MISSING });
    expect(got.update_deal_state.next).toEqual([PRICE_NEXT.withQuote(MISSING), "continue the conversation"]);
    expect(String(facts("update_deal_state").stage)).toContain("Prices: only from create_quote. State no price and no total before the quote is made.");
    expect(JSON.stringify(got)).not.toMatch(MONEY);
    const two = await secondAsk(c);
    expect(two.update.price_question).not.toHaveProperty("unit_prices");
    expect(JSON.stringify(two)).not.toMatch(MONEY);
    await c.end();
  });
});
