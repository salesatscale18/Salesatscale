/**
 * The price list's next volume tier in check_offer and create_quote (lib/agent/tools.ts nextTiersOf; lib/sales-core
 * nextTierFor / nextTierRelevant), with PGlite. A buyer quoted 9 sensors at 590 each asks for a better price for a few
 * more: the result carries the tier from 10 at 550 as data (`next_tier`, minor units before VAT) and as one fact line in
 * the owner's wording. A quote within reach of a tier carries it by the volume_prices setting. No model is called.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { sellerAccounts, users, type Playbook, type User } from "@/db/schema";
import { parseCreateAccount } from "@/lib/accounts/rules";
import { createAccount } from "@/lib/accounts/service";
import { ensureDraftVersion, saveDraftPlaybook, startTestConversation } from "@/lib/agent/service";
import { runTool, type ToolContext, type TurnMemo } from "@/lib/agent/tools";
import type { PlaybookWithOffers, StoredOffer } from "@/lib/agent/offer-settings";
import { DEFAULT_SALES_SETTINGS, type SalesSettings } from "@/lib/sales-core";
import { createTestDb, type TestDb } from "../helpers/db";
import { seedCatalog, seedPricing, type SeedEntry } from "../helpers/pricing";

/** Every offer off: check_offer answers "nothing more", as in the call where the gap was found. */
const NO_OFFERS: StoredOffer[] = [
  { type: "smaller_start", on: false },
  { type: "more_units", on: false, percentBp: 0, minUnits: 0 },
  { type: "decide_now", on: false, percentBp: 0 },
  { type: "general", on: false, percentBp: 0 },
  { type: "pay_yearly", on: false, percentBp: 0 },
];
const ITEMS = [
  { sku: "SNS-200", name: "Wireless fridge sensor", plainName: "Fridge sensor", unit: "device" },
  { sku: "HUB-1", name: "Site hub", unit: "device" },
];
const quoteArgs = (lines: { sku: string; qty: number }[]) => ({ lines, discount_percent: 0, offer: null, sites: null, remove_auto_added: null, exception: null, headline: null, assumed: null });
const objection = { updates: [], next_step: null, objection: { play: "too_expensive", buyer_words: "Is there a better price if we take a few more?", step: 1, attempt: false, status: "open" }, recommendation_confirmed: null, price_asked: null, asked: null };
const settings = (s: Partial<SalesSettings>): SalesSettings => ({ ...DEFAULT_SALES_SETTINGS, ...s });

describe("the price list's next volume tier in check_offer and create_quote", () => {
  let t: Awaited<ReturnType<typeof createTestDb>>;
  let db: TestDb;
  let me: User;
  let n = 0;
  let accounts = 0;

  beforeAll(async () => {
    t = await createTestDb();
    db = t.db;
    [me] = await db.insert(users).values({ clerkId: "u", email: "d@p.test", role: "super_admin" }).returning();
  });
  afterAll(async () => t.close());

  /** An account with these price list entries and every offer off; `chat` starts a test conversation. */
  const seller = async (entries: SeedEntry[], list: { pricesIncludeTax: boolean; taxRateBp: number }, offers: StoredOffer[] = NO_OFFERS) => {
    const p = parseCreateAccount({ tradeName: `Polar ${++accounts}`, market: "IL", languages: ["en"], timezone: "Asia/Jerusalem", currency: "ILS", plan: "pilot", monthlySpendCap: "100", ownerName: "O", ownerEmail: `polar${accounts}@x.test` });
    if (!p.ok) throw new Error();
    const acc = (await createAccount(db, { userId: me.id, actingAs: false }, p.value)).account.id;
    await seedCatalog(db, acc, ITEMS);
    await seedPricing(db, acc, entries, { ...list, userId: me.id });
    const d = await ensureDraftVersion(db, acc);
    const pb: PlaybookWithOffers = { ...d.playbook, fields: [], maxDiscountBp: 500, offers };
    await saveDraftPlaybook(db, acc, pb);
    const playbook: Playbook = (await ensureDraftVersion(db, acc)).playbook;
    await db.update(sellerAccounts).set({ maxDiscountBp: 500 }).where(eq(sellerAccounts.id, acc));
    const chat = async (salesSettings?: SalesSettings) => {
      const c = (await startTestConversation(db, acc, me.id, { language: "en" }))!;
      const memo: TurnMemo = {};
      const call = (name: string, input: Record<string, unknown>) => {
        const ctx: ToolContext = { db, accountId: acc, conversationId: c.conversationId, leadId: c.leadId, playbook, currency: "ILS", callId: `call-${++n}`, language: "en", memo, ...(salesSettings ? { salesSettings } : {}) };
        return runTool(name, input, ctx);
      };
      /** A quote of these lines, then the buyer's ask for a better price (a price objection, then check_offer). */
      const quoteThenAsk = async (lines: { sku: string; qty: number }[], reason = "more_units") => {
        const q = await call("create_quote", quoteArgs(lines));
        expect(q.result).toMatchObject({ ok: true, status: "ready" });
        await call("update_deal_state", objection);
        const o = await call("check_offer", { quote: String(q.result.quote).split(" ")[0], reason, lines: null, sites: null });
        expect(o).toMatchObject({ outcome: "ok", result: { ok: true } });
        return { quote: q.result, offer: o.result };
      };
      return { call, quoteThenAsk };
    };
    return { chat };
  };

  // Prices before VAT (18% added on the quote): the sensor 590, 550 from 10; the hub 1,200, 1,000 from 6.
  const BEFORE_VAT = { pricesIncludeTax: false, taxRateBp: 1800 };
  const ENTRIES: SeedEntry[] = [
    { sku: "SNS-200", oneTime: 59_000, oneTimeTiers: [{ minQty: 10, priceMinor: 55_000 }] },
    { sku: "HUB-1", oneTime: 120_000, oneTimeTiers: [{ minQty: 6, priceMinor: 100_000 }] },
  ];
  const SENSOR_9 = { sku: "SNS-200", fromQty: 10, unitMinor: 55_000, unitsToReach: 1, savingPerUnitMinor: 4_000, totalAtTierMinor: 550_000, totalNowMinor: 531_000 };

  it("the call's case: 9 sensors quoted, an ask for a better price gives the tier from 10 (data and the one line), never a saving on the total", async () => {
    const s = await seller(ENTRIES, BEFORE_VAT);
    const c = await s.chat();
    const { offer } = await c.quoteThenAsk([{ sku: "SNS-200", qty: 9 }]);
    expect(offer).toMatchObject({ offer: null, fits: false });
    expect(offer.next_tier).toEqual([SENSOR_9]);
    expect(offer.next_tier_facts).toEqual(["Price list: from 10 units, ₪550.00 each; 1 more unit reaches it."]);
    expect(JSON.stringify(offer)).not.toMatch(/you save|cheaper/i);
    // reason "next": the account's General offer (5%) comes first, with no next tier; once nothing more can be offered,
    // the tier comes with that answer.
    const c2 = await s.chat();
    const first = await c2.quoteThenAsk([{ sku: "SNS-200", qty: 9 }], "next");
    expect(first.offer).toMatchObject({ fits: true, offer: { trade: "general" } });
    expect(Object.keys(first.offer).some((k) => k.startsWith("next_tier"))).toBe(false);
    const again = await c2.call("check_offer", { quote: String(first.quote.quote).split(" ")[0], reason: "next", lines: null, sites: null });
    expect(again.result).toMatchObject({ ok: true, offer: null, fits: false });
    expect(again.result.next_tier).toEqual([SENSOR_9]);
    expect(again.result.next_tier_facts).toEqual(["Price list: from 10 units, ₪550.00 each; 1 more unit reaches it."]);
  });

  it("volume_prices never: an explicit ask still gives it; with no ask the quote does not", async () => {
    const s = await seller(ENTRIES, BEFORE_VAT);
    const { quote, offer } = await (await s.chat(settings({ volume_prices: "never" }))).quoteThenAsk([{ sku: "SNS-200", qty: 9 }]);
    expect(quote).not.toHaveProperty("next_tier");
    expect(quote).not.toHaveProperty("next_tier_facts");
    expect(offer.next_tier).toEqual([SENSOR_9]);
    expect(offer.next_tier_facts).toEqual(["Price list: from 10 units, ₪550.00 each; 1 more unit reaches it."]);
  });

  it("when_relevant: a quote of 9 with a tier from 10 carries it; a quote of 5 does not, until the buyer asks (3 more units: plural)", async () => {
    const s = await seller(ENTRIES, BEFORE_VAT);
    for (const sales of [undefined, settings({ volume_prices: "when_relevant" })]) {
      const q = await (await s.chat(sales)).call("create_quote", quoteArgs([{ sku: "SNS-200", qty: 9 }]));
      expect(q.result.next_tier).toEqual([SENSOR_9]);
      expect(q.result.next_tier_facts).toEqual(["Price list: from 10 units, ₪550.00 each; 1 more unit reaches it."]);
    }
    const five = await (await s.chat(settings({ volume_prices: "when_relevant" }))).quoteThenAsk([{ sku: "SNS-200", qty: 5 }]);
    expect(five.quote).not.toHaveProperty("next_tier");
    expect(five.quote).not.toHaveProperty("next_tier_facts");
    expect(five.offer.next_tier_facts).toEqual(["Price list: from 10 units, ₪550.00 each; 5 more units reach it."]);
    // always: the quote of 5 carries it too.
    const always = await (await s.chat(settings({ volume_prices: "always" }))).call("create_quote", quoteArgs([{ sku: "SNS-200", qty: 5 }]));
    expect(always.result.next_tier_facts).toEqual(["Price list: from 10 units, ₪550.00 each; 5 more units reach it."]);
  });

  it("the top tier (or no tier above): nothing is added to either result", async () => {
    const s = await seller(ENTRIES, BEFORE_VAT);
    const { quote, offer } = await (await s.chat(settings({ volume_prices: "always" }))).quoteThenAsk([{ sku: "SNS-200", qty: 10 }]);
    for (const r of [quote, offer]) {
      expect(r).not.toHaveProperty("next_tier");
      expect(r).not.toHaveProperty("next_tier_facts");
    }
    const plain = await seller([{ sku: "SNS-200", oneTime: 59_000 }, { sku: "HUB-1", oneTime: 120_000 }], BEFORE_VAT);
    const none = await (await plain.chat(settings({ volume_prices: "always" }))).quoteThenAsk([{ sku: "SNS-200", qty: 9 }]);
    for (const r of [none.quote, none.offer]) expect(Object.keys(r).some((k) => k.startsWith("next_tier"))).toBe(false);
  });

  it("VAT and amount settings: the data is before VAT; the line's amount is as amounts are said", async () => {
    // A list before VAT: said before VAT (default) 550; said including VAT 649.
    const before = await seller(ENTRIES, BEFORE_VAT);
    const incl = await (await before.chat(settings({ amounts_said: "including_vat" }))).call("create_quote", quoteArgs([{ sku: "SNS-200", qty: 9 }]));
    expect(incl.result.next_tier).toEqual([SENSOR_9]);
    expect(incl.result.next_tier_facts).toEqual(["Price list: from 10 units, ₪649.00 each; 1 more unit reaches it."]);
    // A list that includes VAT (696.20 and 649 including 18%): the data before VAT; said before VAT 550, including 649.
    const including = await seller([{ sku: "SNS-200", oneTime: 69_620, oneTimeTiers: [{ minQty: 10, priceMinor: 64_900 }] }], { pricesIncludeTax: true, taxRateBp: 1800 });
    const net = await (await including.chat()).call("create_quote", quoteArgs([{ sku: "SNS-200", qty: 9 }]));
    expect(net.result.next_tier).toEqual([SENSOR_9]);
    expect(net.result.next_tier_facts).toEqual(["Price list: from 10 units, ₪550.00 each; 1 more unit reaches it."]);
    const gross = await (await including.chat(settings({ amounts_said: "including_vat" }))).call("create_quote", quoteArgs([{ sku: "SNS-200", qty: 9 }]));
    expect(gross.result.next_tier).toEqual([SENSOR_9]);
    expect(gross.result.next_tier_facts).toEqual(["Price list: from 10 units, ₪649.00 each; 1 more unit reaches it."]);
    // No VAT: as listed.
    const noVat = await seller(ENTRIES, { pricesIncludeTax: false, taxRateBp: 0 });
    const q = await (await noVat.chat(settings({ amounts_said: "including_vat" }))).call("create_quote", quoteArgs([{ sku: "SNS-200", qty: 9 }]));
    expect(q.result.next_tier_facts).toEqual(["Price list: from 10 units, ₪550.00 each; 1 more unit reaches it."]);
  });

  it("several products: one line per product, naming it; the quote carries only the tier within reach", async () => {
    const s = await seller(ENTRIES, BEFORE_VAT);
    const { quote, offer } = await (await s.chat()).quoteThenAsk([{ sku: "SNS-200", qty: 9 }, { sku: "HUB-1", qty: 4 }]);
    // 4 hubs are not within 20% of 6: the quote names only the sensors' tier, in the single-line form.
    expect(quote.next_tier).toEqual([SENSOR_9]);
    expect(quote.next_tier_facts).toEqual(["Price list: from 10 units, ₪550.00 each; 1 more unit reaches it."]);
    expect(offer.next_tier).toEqual([
      SENSOR_9,
      { sku: "HUB-1", fromQty: 6, unitMinor: 100_000, unitsToReach: 2, savingPerUnitMinor: 20_000, totalAtTierMinor: 600_000, totalNowMinor: 480_000 },
    ]);
    expect(offer.next_tier_facts).toEqual([
      "Price list for Fridge sensor: from 10 units, ₪550.00 each; 1 more unit reaches it.",
      "Price list for Site hub: from 6 units, ₪1,000.00 each; 2 more units reach it.",
    ]);
  });

  it("an offer returned for reason next carries no next tier; an offer for more units does", async () => {
    const offers: StoredOffer[] = [
      { type: "smaller_start", on: false },
      { type: "more_units", on: true, percentBp: 500, minUnits: 10 },
      { type: "decide_now", on: false, percentBp: 0 },
      { type: "general", on: true, percentBp: 500 },
      { type: "pay_yearly", on: false, percentBp: 0 },
    ];
    // Only General on for "next": a 5% offer, with no next tier next to it.
    const generalOnly = await seller(ENTRIES, BEFORE_VAT, offers.map((o) => (o.type === "more_units" ? { ...o, on: false } : o)));
    const next = await (await generalOnly.chat(settings({ volume_prices: "always" }))).quoteThenAsk([{ sku: "SNS-200", qty: 9 }], "next");
    expect(next.offer).toMatchObject({ fits: true, offer: { trade: "general", discount_percent: 5 } });
    expect(Object.keys(next.offer).some((k) => k.startsWith("next_tier"))).toBe(false);
    // More units named: the offer (the volume price for 10) comes with the price list's tier.
    const more = await (await (await seller(ENTRIES, BEFORE_VAT, offers)).chat()).quoteThenAsk([{ sku: "SNS-200", qty: 9 }], "more_units");
    expect(more.offer).toMatchObject({ fits: true, offer: { trade: "more_units" } });
    expect(more.offer.next_tier).toEqual([SENSOR_9]);
    expect(more.offer.next_tier_facts).toEqual(["Price list: from 10 units, ₪550.00 each; 1 more unit reaches it."]);
  });
});
