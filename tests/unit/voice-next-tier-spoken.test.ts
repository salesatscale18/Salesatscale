/**
 * The price list's next volume tier on a call, in words (lib/voice-guarded/next-tier-spoken.ts) and where it sits in
 * the result contract (lib/voice-guarded/result-contract.ts): a fact the agent may mention once on a quote or an offer;
 * the answer itself (say.parts) on check_offer with nothing more to offer. English and Hebrew, one unit and several,
 * before and including VAT (never applied twice), several products, a recurring tier. Pure, free.
 */
import { describe, expect, it } from "vitest";
import type { PriceListEntry } from "@/db/schema";
import type { NextTier } from "@/lib/sales-core";
import {
  nextTierOf, nextTierSpokenFrom, nextTierWords, tierWords, VOLUME_PRICE_KEY, withSpokenTier, type SpokenTierItem,
} from "@/lib/voice-guarded/next-tier-spoken";
import {
  NO_OFFER_NEXT, offerContract, readyQuoteContract, VOLUME_PRICE_ANSWER_NEXT, VOLUME_PRICE_NEXT,
} from "@/lib/voice-guarded/result-contract";
import { checkQuoteAmounts, checkQuoteFraming } from "@/lib/voice-guarded/quote-framing";

const SENSOR: SpokenTierItem = { name: "wireless fridge sensor", fromQty: 10, unitsToReach: 1, amountMinor: 55_000 };
const tier = (o: Partial<NextTier> = {}): NextTier => ({
  sku: "SNS-200", fromQty: 10, unitMinor: 55_000, unitsToReach: 1, savingPerUnitMinor: 4_000, totalAtTierMinor: 550_000, totalNowMinor: 531_000, ...o,
});
const entry = (sku: string, e: Partial<PriceListEntry>): PriceListEntry => ({
  id: sku, accountId: "a", priceListId: "l", sku, oneTimeCharged: false, oneTimeMinor: null, oneTimeTiers: [], recurringCharged: false, recurringMinor: null,
  recurringPeriod: null, recurringTiers: [], customPricingFromQty: null, ...e,
});
const BEFORE = { currency: "ILS", pricesIncludeTax: false, taxRateBp: 1800 };
const INCLUDING = { currency: "ILS", pricesIncludeTax: true, taxRateBp: 1800 };
const NAMES = new Map([["SNS-200", "wireless fridge sensor"], ["GW-10", "site gateway"], ["PLAN", "monitoring plan"]]);
const SALES_INCL = { amounts_said: "including_vat", mention_vat: "only_if_asked" } as const;
const SALES_BEFORE = { amounts_said: "before_vat", mention_vat: "only_if_asked" } as const;

describe("the tier in words", () => {
  it("English: the approved meaning, one unit and several", () => {
    expect(tierWords(SENSOR, "ILS", "en", false).text).toBe("price list: from ten units, five hundred and fifty shekels each; one more unit reaches it");
    expect(tierWords({ ...SENSOR, unitsToReach: 5 }, "ILS", "en", false).text).toBe("price list: from ten units, five hundred and fifty shekels each; five more units reach it");
    expect(tierWords(SENSOR, "ILS", "en", false).phrase).toBe("five hundred and fifty shekels");
  });

  it("Hebrew: the same meaning, יחידה אחת / N יחידות (feminine)", () => {
    expect(tierWords(SENSOR, "ILS", "he", false).text).toBe("מחירון: החל מ־עשר יחידות, חמש מאות וחמישים שקלים ליחידה; עם עוד יחידה אחת מגיעים אליו");
    expect(tierWords({ ...SENSOR, unitsToReach: 5 }, "ILS", "he", false).text).toBe("מחירון: החל מ־עשר יחידות, חמש מאות וחמישים שקלים ליחידה; עם עוד חמש יחידות מגיעים אליו");
    expect(tierWords({ ...SENSOR, fromQty: 2, unitsToReach: 1 }, "ILS", "he", false).text).toContain("החל מ־שתי יחידות");
    expect(tierWords({ ...SENSOR, unitsToReach: 2 }, "ILS", "he", false).text).toContain("עם עוד שתי יחידות מגיעים אליו");
  });

  it("several products: each named by its plain name (en, he)", () => {
    const hub: SpokenTierItem = { name: "site gateway", fromQty: 6, unitsToReach: 2, amountMinor: 100_000 };
    expect(nextTierWords([SENSOR, hub], "ILS", "en")!.facts).toEqual([
      "price list for wireless fridge sensor: from ten units, five hundred and fifty shekels each; one more unit reaches it",
      "price list for site gateway: from six units, one thousand shekels each; two more units reach it",
    ]);
    expect(nextTierWords([SENSOR, hub], "ILS", "he")!.facts).toEqual([
      "מחירון עבור wireless fridge sensor: החל מ־עשר יחידות, חמש מאות וחמישים שקלים ליחידה; עם עוד יחידה אחת מגיעים אליו",
      "מחירון עבור site gateway: החל מ־שש יחידות, אלף שקלים ליחידה; עם עוד שתי יחידות מגיעים אליו",
    ]);
    expect(nextTierWords([SENSOR], "ILS", "en")!.facts[0]).toMatch(/^price list: /);
  });

  it("a recurring tier: per period, each", () => {
    const plan: SpokenTierItem = { name: "monitoring plan", fromQty: 5, unitsToReach: 1, amountMinor: 8_000, period: "month" };
    expect(tierWords(plan, "ILS", "en", false).text).toBe("price list: from five units, eighty shekels a month each; one more unit reaches it");
    expect(tierWords(plan, "ILS", "he", false).text).toBe("מחירון: החל מ־חמש יחידות, שמונים שקלים לחודש ליחידה; עם עוד יחידה אחת מגיעים אליו");
    expect(tierWords({ ...plan, period: "year" }, "ILS", "en", false).text).toContain("eighty shekels a year each");
  });

  it("never a saving on the total, no figure, no VAT word", () => {
    for (const lang of ["en", "he"] as const) {
      const s = nextTierWords([SENSOR, { ...SENSOR, unitsToReach: 3 }], "ILS", lang)!;
      expect(s.facts.join(" ")).not.toMatch(/save|saving|cheaper|total|VAT|מע״מ|חיסכון|\d|₪/i);
    }
  });
});

describe("nextTierSpokenFrom: the amount by amounts_said, from the list's own amount (never VAT twice)", () => {
  const sensor = entry("SNS-200", { oneTimeCharged: true, oneTimeMinor: 59_000, oneTimeTiers: [{ minQty: 10, priceMinor: 55_000 }] });

  it("a list before VAT: 550 before VAT (default), 649 including VAT", () => {
    const p = { list: BEFORE, entries: [sensor], names: NAMES };
    expect(nextTierSpokenFrom([tier()], p, "en")!).toEqual({
      facts: ["price list: from ten units, five hundred and fifty shekels each; one more unit reaches it"], phrases: ["five hundred and fifty shekels"], values: [550],
    });
    expect(nextTierSpokenFrom([tier()], p, "en", SALES_BEFORE)!.values).toEqual([550]);
    const incl = nextTierSpokenFrom([tier()], p, "en", SALES_INCL)!;
    expect(incl.facts).toEqual(["price list: from ten units, six hundred and forty-nine shekels each; one more unit reaches it"]);
    expect(incl.values).toEqual([649]);
    expect(nextTierSpokenFrom([tier()], p, "he", SALES_INCL)!.facts[0]).toContain("שש מאות ארבעים ותשעה שקלים ליחידה");
  });

  it("a list that includes VAT (649 listed): 550 before VAT, 649 including (as listed, not 765.82)", () => {
    const incl = entry("SNS-200", { oneTimeCharged: true, oneTimeMinor: 69_620, oneTimeTiers: [{ minQty: 10, priceMinor: 64_900 }] });
    const p = { list: INCLUDING, entries: [incl], names: NAMES };
    expect(nextTierSpokenFrom([tier()], p, "en")!.values).toEqual([550]);
    expect(nextTierSpokenFrom([tier()], p, "en", SALES_INCL)!.values).toEqual([649]);
  });

  it("several products named; a recurring tier with its period; a tier no longer on the list left out", () => {
    const gw = entry("GW-10", { oneTimeCharged: true, oneTimeMinor: 120_000, oneTimeTiers: [{ minQty: 6, priceMinor: 100_000 }] });
    const plan = entry("PLAN", { recurringCharged: true, recurringMinor: 9_000, recurringPeriod: "month", recurringTiers: [{ minQty: 5, priceMinor: 8_000 }] });
    const p = { list: BEFORE, entries: [sensor, gw, plan], names: NAMES };
    const both = nextTierSpokenFrom([tier(), tier({ sku: "GW-10", fromQty: 6, unitMinor: 100_000, unitsToReach: 2 })], p, "en")!;
    expect(both.facts).toEqual([
      "price list for wireless fridge sensor: from ten units, five hundred and fifty shekels each; one more unit reaches it",
      "price list for site gateway: from six units, one thousand shekels each; two more units reach it",
    ]);
    expect(both.values).toEqual([550, 1000]);
    expect(nextTierSpokenFrom([tier({ sku: "PLAN", fromQty: 5, unitMinor: 8_000, unitsToReach: 1 })], p, "en")!.facts)
      .toEqual(["price list: from five units, eighty shekels a month each; one more unit reaches it"]);
    // The list changed since (550 is no longer its tier): nothing said.
    expect(nextTierSpokenFrom([tier({ unitMinor: 54_000 })], p, "en")).toBeNull();
    expect(nextTierSpokenFrom([tier({ sku: "NOPE" })], p, "en")).toBeNull();
  });

  it("nextTierOf: only valid entries", () => {
    expect(nextTierOf(null)).toEqual([]);
    expect(nextTierOf([tier(), { sku: "X" }, null, { ...tier(), unitsToReach: 0 }])).toEqual([tier()]);
  });
});

describe("withSpokenTier: the figures never reach the call model", () => {
  const result = { ok: true, next_tier: [tier()], next_tier_facts: ["Price list: from 10 units, ₪550.00 each; 1 more unit reaches it."], quote: "Q-1 v1" };

  it("both keys off; the words in volume_price", () => {
    const out = withSpokenTier(result, { facts: ["price list: …"] });
    expect(out).toEqual({ ok: true, quote: "Q-1 v1", [VOLUME_PRICE_KEY]: ["price list: …"] });
    expect(JSON.stringify(out)).not.toMatch(/₪|next_tier/);
  });

  it("no spoken tier: both keys off, nothing added; a result without them: as it is", () => {
    expect(withSpokenTier(result, null)).toEqual({ ok: true, quote: "Q-1 v1" });
    const plain = { ok: true };
    expect(withSpokenTier(plain, null)).toBe(plain);
  });
});

describe("where the tier sits in the result contract", () => {
  const TIER = ["price list: from ten units, five hundred and fifty shekels each; one more unit reaches it"];

  it("a ready quote: a fact with a 'may mention once' hint, never one of say.parts", () => {
    const c = readyQuoteContract({ ok: true, say_in_order: ["each sensor: five hundred and ninety shekels", "the one-time total: …"], order: "o", volume_price: TIER });
    expect(c.facts.volume_price).toEqual(TIER);
    expect(c.say!.parts).toEqual(["each sensor: five hundred and ninety shekels", "the one-time total: …"]);
    expect(c.next.at(-1)).toBe(VOLUME_PRICE_NEXT);
    // No tier: no hint.
    expect(readyQuoteContract({ ok: true, say_in_order: ["x"] }).next).not.toContain(VOLUME_PRICE_NEXT);
  });

  it("check_offer with nothing more to offer: the tier is the answer (say.parts), not a fact", () => {
    const c = offerContract({ ok: true, offer: null, fits: false, why: "not_offered_by_seller", next_available: true, volume_price: TIER });
    expect(c.say).toEqual({ order: "the price list's volume price", parts: TIER, then: "one closing question" });
    expect(c.facts).not.toHaveProperty("volume_price");
    expect(c.next).toEqual([VOLUME_PRICE_ANSWER_NEXT, "check_offer next if the buyer asks for another option"]);
    expect(c.next).not.toContain(NO_OFFER_NEXT);
    // Without a tier: as before.
    const none = offerContract({ ok: true, offer: null, fits: false, why: "x" });
    expect(none.say).toBeUndefined();
    expect(none.next).toEqual([NO_OFFER_NEXT]);
  });

  it("check_offer with an offer: the offer is said; the tier a fact with the hint", () => {
    const c = offerContract({ ok: true, offer: { trade: "more_units" }, volume_price: TIER });
    expect(c.facts.volume_price).toEqual(TIER);
    expect(c.say).toBeUndefined();
    expect(c.next.at(-1)).toBe(VOLUME_PRICE_NEXT);
  });
});

describe("the after-quote checks with the tier's amount allowed", () => {
  const reply = "Each sensor is five hundred and ninety shekels; the one-time total is six thousand two hundred and twenty shekels. From ten units it's five hundred and fifty shekels each.";

  it("audio (by value): 550 among the allowed values passes; without it, flagged", () => {
    const base = { allowed: [590, 660, 6220, 90], required: [6220], items: [590] };
    expect(checkQuoteAmounts(reply, base)).toEqual({ ok: false, reason: "amount not from the quote" });
    expect(checkQuoteAmounts(reply, { ...base, allowed: [...base.allowed, 550] })).toEqual({ ok: true });
  });

  it("text (word for word): the tier's phrase among the allowed phrases passes", () => {
    const base = { allowed: ["five hundred and ninety shekels", "six thousand two hundred and twenty shekels"], required: ["six thousand two hundred and twenty shekels"] };
    expect(checkQuoteFraming(reply, base).ok).toBe(false);
    expect(checkQuoteFraming(reply, { ...base, allowed: [...base.allowed, "five hundred and fifty shekels"] })).toEqual({ ok: true });
  });
});
