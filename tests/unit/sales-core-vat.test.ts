/**
 * lib/sales-core/vat-words.ts: the VAT wording generated from the settings amounts_said and mention_vat, and the VAT
 * settings on what is said (quoteWords, the short quote, the unit prices). With the defaults (or no settings) every
 * generated text is today's, byte for byte. Also volumeRelevant and volumeAskOf (lib/sales-core/volume.ts).
 * Polar demo figures: 3 sensors at 590, 1 kitchen hub at 660 + 90 a month, 1 installation at 250: 2,680 one time and
 * 90 a month before VAT (3,162.40 and 106.20 with VAT 18%).
 */
import { describe, expect, it } from "vitest";
import type { PriceListEntry } from "@/db/schema";
import {
  amountSaid, beforeVat, DEFAULT_SALES_SETTINGS, includingVat, PRICE_ASKED_AGAIN, priceAskedAgainRule, quoteWords, unitPricesVatClause, vatBasisPart, vatLine,
  vatMentionFact, volumeAskOf, volumeRelevant, BETTER_PRICE_WORDS, VOLUME_WORDS, type QuoteWordsInput, type QuoteWordsLine, type VatSettings,
} from "@/lib/sales-core";
import { LEAN_PRICES_LINE, leanPricesLine, leanStable } from "@/lib/voice-guarded/lean";
import { PRICE_NEXT, priceQuestionResult } from "@/lib/voice-guarded/price-question";
import { quoteSpokenText, type SpokenInput } from "@/lib/voice-guarded/quote-spoken";
import { unitPricesBeforeVat } from "@/lib/voice-guarded/unit-prices";
import * as chatPriceAsk from "@/lib/agent/v2/price-ask";

const TODAY_VAT_LINE = "Amounts are before VAT; mention VAT only if the buyer asks (from the result's facts).";
const TODAY_RULE = "Asked again without that information: you may give the unit prices (each item and any monthly fee; they are before VAT, and VAT is not mentioned unless the buyer asks) and briefly how the total is built; never refuse or stall a buyer who wants to move ahead. Unit prices only from a tool result, never from memory or these instructions.";
const TODAY_PRICES_LINE = "- Prices: say a price, total or discount only from a tool result (create_quote, check_offer, or the unit prices update_deal_state gives), never from memory. A price question: record price_asked with update_deal_state first; its result says what is open. Amounts are before VAT; mention VAT only if the buyer asks (from the result's facts).";

const BEFORE_ASKED: VatSettings = { amounts_said: "before_vat", mention_vat: "only_if_asked" };
const BEFORE_ALWAYS: VatSettings = { amounts_said: "before_vat", mention_vat: "always" };
const INCL_ASKED: VatSettings = { amounts_said: "including_vat", mention_vat: "only_if_asked" };
const INCL_ALWAYS: VatSettings = { amounts_said: "including_vat", mention_vat: "always" };

describe("VAT wording: the defaults are today's text", () => {
  it("vatLine, the rule clause, price_asked_again and the call's prices line", () => {
    for (const s of [undefined, DEFAULT_SALES_SETTINGS, BEFORE_ASKED]) {
      expect(vatLine(s)).toBe(TODAY_VAT_LINE);
      expect(unitPricesVatClause(s)).toBe("they are before VAT, and VAT is not mentioned unless the buyer asks");
      expect(priceAskedAgainRule(s)).toEqual(PRICE_ASKED_AGAIN);
      expect(leanPricesLine(s)).toBe(TODAY_PRICES_LINE);
      expect(vatBasisPart(s, "en")).toBeNull();
      expect(vatBasisPart(s, "he")).toBeNull();
      expect(vatMentionFact(s)).toBe("only if the buyer asks about VAT");
    }
    expect(PRICE_ASKED_AGAIN.text).toBe(TODAY_RULE);
    expect(LEAN_PRICES_LINE).toBe(TODAY_PRICES_LINE);
  });
});

describe("VAT wording: the four combinations", () => {
  it("the generated prompt line and rule clause (the instructions are English on every call)", () => {
    expect(vatLine(BEFORE_ASKED)).toBe(TODAY_VAT_LINE);
    expect(vatLine(BEFORE_ALWAYS)).toBe("Amounts are before VAT; when you give amounts, say once that they are before VAT (the result gives that part).");
    expect(vatLine(INCL_ASKED)).toBe("Amounts include VAT; mention VAT only if the buyer asks (from the result's facts).");
    expect(vatLine(INCL_ALWAYS)).toBe("Amounts include VAT; when you give amounts, say once that they include VAT (the result gives that part).");
    expect(unitPricesVatClause(BEFORE_ALWAYS)).toBe("they are before VAT, and you say so once");
    expect(unitPricesVatClause(INCL_ASKED)).toBe("they include VAT, and VAT is not mentioned unless the buyer asks");
    expect(unitPricesVatClause(INCL_ALWAYS)).toBe("they include VAT, and you say so once");
    for (const s of [BEFORE_ALWAYS, INCL_ASKED, INCL_ALWAYS]) {
      const rule = priceAskedAgainRule(s);
      expect(rule.key).toBe(PRICE_ASKED_AGAIN.key);
      expect(rule.text).toContain(`(each item and any monthly fee; ${unitPricesVatClause(s)})`);
      expect(leanPricesLine(s)).toBe(TODAY_PRICES_LINE.replace(TODAY_VAT_LINE, vatLine(s)));
    }
  });

  it("the spoken basis part, English and Hebrew (mention_vat always only)", () => {
    expect([vatBasisPart(BEFORE_ALWAYS, "en"), vatBasisPart(INCL_ALWAYS, "en")]).toEqual(["these prices are before VAT", "these prices include VAT"]);
    expect([vatBasisPart(BEFORE_ALWAYS, "he"), vatBasisPart(INCL_ALWAYS, "he")]).toEqual(["המחירים לפני מע״מ", "המחירים כוללים מע״מ"]);
    expect([vatBasisPart(INCL_ASKED, "en"), vatBasisPart(INCL_ASKED, "he")]).toEqual([null, null]);
  });

  it("the lean prompt carries the generated line once, and the rule with its clause", () => {
    const v2 = "- Prices reach you only once the buyer confirmed the recommendation, asked the price, or has a quote. When the buyer asks the price first, record price_asked with update_deal_state before you look prices up.";
    for (const s of [BEFORE_ASKED, BEFORE_ALWAYS, INCL_ASKED, INCL_ALWAYS]) {
      const text = leanStable(v2, s).text;
      expect(text.split(vatLine(s)).length - 1).toBe(1);
      expect(text).toContain(priceAskedAgainRule(s).text);
    }
    expect(leanStable(v2).text).toBe(leanStable(v2, DEFAULT_SALES_SETTINGS).text);
  });
});

const digits = { money: (m: number) => `₪${m / 100}`, count: (qty: number, name: string) => `${qty} × ${name}` };
const sensor: QuoteWordsLine = { sku: "SNS-200", name: "wireless fridge sensor", qty: 3, charge: "one_time", unitMinor: 59_000, totalMinor: 177_000 };
const hubOne: QuoteWordsLine = { sku: "GW-10", name: "kitchen hub", qty: 1, charge: "one_time", unitMinor: 66_000, totalMinor: 66_000 };
const hubRec: QuoteWordsLine = { sku: "GW-10", name: "kitchen hub", qty: 1, charge: "recurring", unitMinor: 9_000, totalMinor: 9_000 };
const inst: QuoteWordsLine = { sku: "INST-1", name: "installation", qty: 1, charge: "one_time", unitMinor: 25_000, totalMinor: 25_000, service: true };
const polar: QuoteWordsInput = {
  lines: [sensor, hubOne, hubRec, inst], pricesIncludeTax: false, taxRateBp: 1800, discountBp: 0,
  oneTimeTotalMinor: 316_240, recurringTotalMinor: 10_620, oneTimeTaxMinor: 48_240, recurringTaxMinor: 1_620, period: "month", language: "en", ...digits,
};
/** The same quote on a price list that includes VAT (unit prices and line totals stored with the VAT). */
const gross = (l: QuoteWordsLine): QuoteWordsLine => ({ ...l, unitMinor: includingVat(l.unitMinor!, polar), totalMinor: includingVat(l.totalMinor!, polar) });
const polarGross: QuoteWordsInput = { ...polar, lines: polar.lines.map(gross), pricesIncludeTax: true };

const INCL_PARTS = [
  "each wireless fridge sensor: ₪696.2",
  "each kitchen hub: ₪778.8, plus ₪106.2 a month",
  "for 3 × wireless fridge sensor, 1 × kitchen hub and installation",
  "the one-time total: ₪3162.4",
  "the monthly total: ₪106.2 a month",
];

describe("quoteWords with the VAT settings", () => {
  it("includingVat / amountSaid: the VAT added only when the list excludes it, never twice", () => {
    expect(includingVat(59_000, { pricesIncludeTax: false, taxRateBp: 1800 })).toBe(69_620);
    expect(includingVat(69_620, { pricesIncludeTax: true, taxRateBp: 1800 })).toBe(69_620);
    expect(includingVat(59_000, { pricesIncludeTax: false, taxRateBp: 0 })).toBe(59_000);
    expect(amountSaid(69_620, { pricesIncludeTax: true, taxRateBp: 1800 })).toBe(59_000);
    expect(amountSaid(69_620, { pricesIncludeTax: true, taxRateBp: 1800 }, INCL_ASKED)).toBe(69_620);
    expect(amountSaid(59_000, { pricesIncludeTax: false, taxRateBp: 1800 }, INCL_ASKED)).toBe(69_620);
    expect(beforeVat(includingVat(59_000, { pricesIncludeTax: false, taxRateBp: 1800 }), { pricesIncludeTax: true, taxRateBp: 1800 })).toBe(59_000);
  });

  it("defaults: the settings stored explicitly give today's words exactly", () => {
    const today = quoteWords(polar);
    for (const s of [DEFAULT_SALES_SETTINGS, BEFORE_ASKED]) {
      const w = quoteWords({ ...polar, sales: s });
      expect({ ...w, amounts: [...w.amounts] }).toEqual({ ...today, amounts: [...today.amounts] });
    }
  });

  it("including VAT, a list that excludes VAT: unit prices with the VAT added, the quote's totals, the before-VAT totals as facts", () => {
    const w = quoteWords({ ...polar, sales: INCL_ASKED });
    expect(w.parts).toEqual(INCL_PARTS);
    expect(w.totals).toEqual(["₪3162.4", "₪106.2"]);
    expect(w.unitMinors).toEqual([69_620, 77_880, 10_620]);
    expect(w.vat).toEqual({
      amounts_said: "including VAT", rate: "18%", one_time_total_before_vat: "₪2680", monthly_total_before_vat: "₪90 a month", mention: "only if the buyer asks about VAT",
    });
    expect(w.parts.join(" ")).not.toMatch(/VAT/);
    expect(w.sentence).toBe("Each wireless fridge sensor is ₪696.2 and each kitchen hub is ₪778.8, plus ₪106.2 a month. For 3 × wireless fridge sensor, 1 × kitchen hub and installation, that's ₪3162.4 one time and ₪106.2 a month.");
  });

  it("including VAT, a list that includes VAT: the unit prices as they are (never twice); before VAT: the VAT taken out", () => {
    expect(quoteWords({ ...polarGross, sales: INCL_ASKED }).parts).toEqual(INCL_PARTS);
    expect(quoteWords(polarGross).parts).toEqual(quoteWords(polar).parts);
  });

  it("including VAT with a discount: the discounted totals from the quote's tax amounts", () => {
    // 10% off: 2,412 + VAT 434.16 = 2,846.16 one time; 81 + VAT 14.58 = 95.58 a month.
    const q: QuoteWordsInput = { ...polar, discountBp: 1000, oneTimeTotalMinor: 284_616, oneTimeTaxMinor: 43_416, recurringTotalMinor: 9_558, recurringTaxMinor: 1_458 };
    const incl = quoteWords({ ...q, sales: INCL_ASKED });
    expect(incl.parts.slice(-2)).toEqual(["with the discount, the one-time total: ₪2846.16", "the monthly total: ₪95.58 a month"]);
    expect(incl.parts[0]).toBe("each wireless fridge sensor: ₪696.2");
    expect(incl.vat).toMatchObject({ one_time_total_before_vat: "₪2412", monthly_total_before_vat: "₪81 a month" });
    const before = quoteWords(q);
    expect(before.parts.slice(-2)).toEqual(["with the discount, the one-time total: ₪2412", "the monthly total: ₪81 a month"]);
  });

  it("mention_vat always: one basis part, last, once; in the sentence too; English and Hebrew", () => {
    const b = quoteWords({ ...polar, sales: BEFORE_ALWAYS });
    expect(b.parts).toEqual([...quoteWords(polar).parts, "these prices are before VAT"]);
    expect(b.sentence.endsWith(" These prices are before VAT.")).toBe(true);
    expect(b.vat.mention).toBe("once with the amounts, as the part that states it says");
    const i = quoteWords({ ...polar, sales: INCL_ALWAYS, order: "totals_then_items" });
    expect(i.parts.filter((p) => /VAT/.test(p))).toEqual(["these prices include VAT"]);
    expect(i.parts.at(-1)).toBe("these prices include VAT");
    expect(quoteWords({ ...polar, language: "he", sales: INCL_ALWAYS }).parts.at(-1)).toBe("המחירים כוללים מע״מ");
    expect(quoteWords({ ...polar, language: "he", sales: BEFORE_ALWAYS }).parts.at(-1)).toBe("המחירים לפני מע״מ");
    // No VAT in the market, or nothing to pay: no basis part.
    expect(quoteWords({ ...polar, taxRateBp: 0, oneTimeTaxMinor: 0, recurringTaxMinor: 0, sales: INCL_ALWAYS }).parts.join(" ")).not.toMatch(/VAT/);
  });

  it("the short spoken quote (voice): the parts, lines_spoken and the basis on the setting's basis", () => {
    const spoken: SpokenInput = {
      lines: polar.lines.map((l) => ({ sku: l.sku, name: l.name, qty: l.qty, recurring: l.charge === "recurring", unitMinor: l.unitMinor, totalMinor: l.totalMinor, ...(l.service ? { service: true } : {}) })),
      currency: "ILS", pricesIncludeTax: false, taxRateBp: 1800, discountBp: 0, oneTimeTotalMinor: 316_240, recurringTotalMinor: 10_620, period: "month",
      deliveryBy: null, language: "en", short: true, oneTimeTaxMinor: 48_240, recurringTaxMinor: 1_620,
    };
    const today = quoteSpokenText(spoken);
    expect(quoteSpokenText({ ...spoken, sales: DEFAULT_SALES_SETTINGS })).toEqual(today);
    const s = quoteSpokenText({ ...spoken, sales: INCL_ASKED });
    expect(s.sayInOrder).toEqual([
      "each wireless fridge sensor: six hundred and ninety-six shekels",
      "each kitchen hub: seven hundred and seventy-nine shekels, plus one hundred and six shekels a month",
      "for three wireless fridge sensors, one kitchen hub and installation",
      "the one-time total: three thousand one hundred and sixty-two shekels",
      "the monthly total: one hundred and six shekels a month",
    ]);
    expect(s.linesBasis).toBe("item prices and totals include VAT");
    expect(s.linesSpoken[0]).toMatchObject({ item: "wireless fridge sensor", unit_price_say: "six hundred and ninety-six shekels each, one time" });
    expect(s.itemValues).toEqual([696.2, 778.8, 106.2, 2088.6, 295]);
    expect(s.totalValues).toEqual([3162.4, 106.2]);
    expect(quoteSpokenText({ ...spoken, language: "he", sales: INCL_ASKED }).linesBasis).toBe("כל הסכומים כוללים מע״מ");
  });
});

describe("unit prices with the VAT settings", () => {
  const entry = (sku: string, e: Partial<PriceListEntry>): PriceListEntry => ({
    id: sku, accountId: "a", priceListId: "l", sku, oneTimeCharged: false, oneTimeMinor: null, oneTimeTiers: [], recurringCharged: false, recurringMinor: null,
    recurringPeriod: null, recurringTiers: [], customPricingFromQty: null, ...e,
  });
  const items = [{ sku: "S", name: "Sensor", plainName: "fridge sensor", unit: "device", active: true }, { sku: "H", name: "Hub", plainName: null, unit: "site", active: true }];
  const net = [
    entry("S", { oneTimeCharged: true, oneTimeMinor: 59_000, oneTimeTiers: [{ minQty: 10, priceMinor: 55_000 }] }),
    entry("H", { recurringCharged: true, recurringMinor: 9_000, recurringPeriod: "month" }),
  ];
  const list = { currency: "ILS", pricesIncludeTax: false, taxRateBp: 1800 };

  it("defaults: today's answer exactly", () => {
    expect(unitPricesBeforeVat(items, net, list, "en", DEFAULT_SALES_SETTINGS)).toEqual(unitPricesBeforeVat(items, net, list, "en"));
  });

  it("including VAT: the VAT added on a list that excludes it, as it is on one that includes it", () => {
    // A quantity of ten known: the tier at ten is relevant (volume_prices when_relevant, the default), with the VAT too.
    const ten = { qty: () => 10, asked: false, betterPrice: false };
    const u = unitPricesBeforeVat(items, net, list, "en", INCL_ASKED, ten)!;
    expect(u.items).toEqual([
      { item: "fridge sensor", per: "device", price: "six hundred and ninety-six shekels and twenty agorot", volume: ["from ten: six hundred and forty-nine shekels"] },
      { item: "Hub", per: "site", fee: "one hundred and six shekels and twenty agorot a month" },
    ]);
    expect(u.vat).toBe("the prices above include VAT 18%. Mention VAT only if the buyer asks about it");
    expect(u.say_basis).toBeUndefined();
    const grossEntries = [entry("S", { oneTimeCharged: true, oneTimeMinor: 69_620, oneTimeTiers: [{ minQty: 10, priceMinor: 64_900 }] }), entry("H", { recurringCharged: true, recurringMinor: 10_620, recurringPeriod: "month" })];
    expect(unitPricesBeforeVat(items, grossEntries, { ...list, pricesIncludeTax: true }, "en", INCL_ASKED, ten)!.items).toEqual(u.items);
  });

  it("mention_vat always: say_basis once and the next action says it; Hebrew", () => {
    const b = unitPricesBeforeVat(items, net, list, "en", BEFORE_ALWAYS)!;
    expect(b.say_basis).toBe("these prices are before VAT");
    expect(b.vat).toBe("the prices above are before VAT; VAT 18% is added on the quote. State it once with the prices (say_basis)");
    expect(priceQuestionResult(2, ["Number of sites"], () => b).next).toBe(PRICE_NEXT.unitPrices(["Number of sites"], true));
    expect(PRICE_NEXT.unitPrices(["Number of sites"], true)).toContain("say_basis once");
    expect(PRICE_NEXT.unitPrices(["Number of sites"])).toBe(PRICE_NEXT.unitPrices(["Number of sites"], false));
    expect(unitPricesBeforeVat(items, net, list, "he", INCL_ALWAYS)!.say_basis).toBe("המחירים כוללים מע״מ");
  });
});

describe("volumeRelevant", () => {
  it("an ask for a better price or a discount: always relevant", () => {
    expect(volumeRelevant({ qty: null, tierMinQty: 50, askedForBetterPrice: true })).toBe(true);
    expect(volumeRelevant({ qty: 1, tierMinQty: 50, askedForBetterPrice: true })).toBe(true);
  });
  it("a known quantity within about 20% below the tier's minimum, or above it", () => {
    expect(volumeRelevant({ qty: 8, tierMinQty: 10 })).toBe(true);
    expect(volumeRelevant({ qty: 10, tierMinQty: 10 })).toBe(true);
    expect(volumeRelevant({ qty: 12, tierMinQty: 10 })).toBe(true);
    expect(volumeRelevant({ qty: 7, tierMinQty: 10 })).toBe(false);
    expect(volumeRelevant({ qty: 40, tierMinQty: 50 })).toBe(true);
    expect(volumeRelevant({ qty: 39, tierMinQty: 50 })).toBe(false);
  });
  it("an unknown quantity with no ask, or nonsense: false", () => {
    expect(volumeRelevant({ tierMinQty: 10 })).toBe(false);
    expect(volumeRelevant({ qty: null, tierMinQty: 10, askedForBetterPrice: false })).toBe(false);
    expect(volumeRelevant({ qty: 0, tierMinQty: 10 })).toBe(false);
    expect(volumeRelevant({ qty: Number.NaN, tierMinQty: 10 })).toBe(false);
    expect(volumeRelevant({ qty: 5, tierMinQty: 0 })).toBe(false);
  });
});

describe("volumeAskOf (moved from lib/agent/v2/price-ask.ts, which re-exports it)", () => {
  it("chat's old import path gives the same detectors", () => {
    expect(chatPriceAsk.volumeAskOf).toBe(volumeAskOf);
    expect(chatPriceAsk.VOLUME_WORDS).toBe(VOLUME_WORDS);
    expect(chatPriceAsk.BETTER_PRICE_WORDS).toBe(BETTER_PRICE_WORDS);
  });
  it("the largest quantity that is not money, a date, a time, a phone number or a year; volume and better-price asks", () => {
    expect(volumeAskOf(["We have 3 fridges", "How much for 12 sensors?"])).toEqual({ quantity: 12, asked: false });
    expect(volumeAskOf(["Budget is ₪5,000 and 500 NIS a month, 10% off?", "Call me 050-1234567 on 15/12 at 10:30, before 2027"])).toEqual({ quantity: null, asked: false });
    expect(volumeAskOf(["Is there a bulk price?"])).toEqual({ quantity: null, asked: true });
    expect(volumeAskOf(["יש הנחת כמות?"])).toEqual({ quantity: null, asked: true });
    expect(volumeAskOf(["אפשר הנחה?"])).toEqual({ quantity: null, asked: false, betterPrice: true });
    expect(volumeAskOf(["Can you do better on 40 units?"])).toEqual({ quantity: 40, asked: false, betterPrice: true });
  });
});
