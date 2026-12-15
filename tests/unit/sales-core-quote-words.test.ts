/**
 * lib/sales-core/quote-words.ts: a quote said as its price logic (pure), with a digits formatter (chat) and a words
 * formatter (voice). Polar demo figures: 3 sensors at 590, 1 kitchen hub at 660 + 90 a month, 1 installation at 250:
 * 2,680 one time and 90 a month before VAT (3,162.40 and 106.20 with VAT 18%).
 */
import { describe, expect, it } from "vitest";
import { beforeVat, quoteWords, type QuoteWordsInput, type QuoteWordsLine } from "@/lib/sales-core";
import { quantityWords, wholeMoneyWords } from "@/lib/voice-guarded/money-words";
import { pluralName } from "@/lib/voice-guarded/quote-summary";
import { quoteSpokenText, type SpokenInput } from "@/lib/voice-guarded/quote-spoken";

const digits = { money: (m: number) => `₪${m / 100}`, count: (qty: number, name: string) => `${qty} × ${name}` };
const words = (lang: "en" | "he") => ({
  money: (m: number) => wholeMoneyWords(m, "ILS", lang),
  count: (qty: number, name: string) => lang === "he"
    ? (qty === 1 ? name : `${qty === 2 ? "שתי" : quantityWords(qty, "he")} יחידות ${name}`)
    : `${quantityWords(qty, "en")} ${qty === 1 ? name : pluralName(name)}`,
});

const sensor: QuoteWordsLine = { sku: "SNS-200", name: "wireless fridge sensor", qty: 3, charge: "one_time", unitMinor: 59_000, totalMinor: 177_000 };
const hubOne: QuoteWordsLine = { sku: "GW-10", name: "kitchen hub", qty: 1, charge: "one_time", unitMinor: 66_000, totalMinor: 66_000 };
const hubRec: QuoteWordsLine = { sku: "GW-10", name: "kitchen hub", qty: 1, charge: "recurring", unitMinor: 9_000, totalMinor: 9_000 };
const inst: QuoteWordsLine = { sku: "INST-1", name: "installation", qty: 1, charge: "one_time", unitMinor: 25_000, totalMinor: 25_000, service: true };

const polar: Omit<QuoteWordsInput, "money" | "count"> = {
  lines: [sensor, hubOne, hubRec, inst], pricesIncludeTax: false, taxRateBp: 1800, discountBp: 0,
  oneTimeTotalMinor: 316_240, recurringTotalMinor: 10_620, oneTimeTaxMinor: 48_240, recurringTaxMinor: 1_620, period: "month", language: "en",
};

describe("quoteWords: the price logic", () => {
  it("digits: each main product's unit price, then the quantities, then a total per charge type, before VAT", () => {
    const w = quoteWords({ ...polar, ...digits });
    expect(w.order).toBe("items_then_totals");
    expect(w.parts).toEqual([
      "each wireless fridge sensor: ₪590",
      "each kitchen hub: ₪660, plus ₪90 a month",
      "for 3 × wireless fridge sensor, 1 × kitchen hub and installation",
      "the one-time total: ₪2680",
      "the monthly total: ₪90 a month",
    ]);
    expect(w.sentence).toBe("Each wireless fridge sensor is ₪590 and each kitchen hub is ₪660, plus ₪90 a month. For 3 × wireless fridge sensor, 1 × kitchen hub and installation, that's ₪2680 one time and ₪90 a month.");
    expect(w.vat).toEqual({
      amounts_said: "before VAT", rate: "18%", one_time_total_including_vat: "₪3162.4", monthly_total_including_vat: "₪106.2 a month",
      mention: "only if the buyer asks about VAT",
    });
    expect(w.totals).toEqual(["₪2680", "₪90"]);
    expect(w.unitMinors).toEqual([59_000, 66_000, 9_000]);
  });

  it("words: the same parts voice says (quoteSpokenText short)", () => {
    for (const language of ["en", "he"] as const) {
      const w = quoteWords({ ...polar, language, ...words(language) });
      const spoken: SpokenInput = {
        lines: polar.lines.map((l) => ({ sku: l.sku, name: l.name, qty: l.qty, recurring: l.charge === "recurring", unitMinor: l.unitMinor, totalMinor: l.totalMinor, ...(l.service ? { service: true } : {}) })),
        currency: "ILS", pricesIncludeTax: false, taxRateBp: 1800, discountBp: 0, oneTimeTotalMinor: 316_240, recurringTotalMinor: 10_620, period: "month",
        deliveryBy: null, language, short: true, oneTimeTaxMinor: 48_240, recurringTaxMinor: 1_620,
      };
      const s = quoteSpokenText(spoken);
      expect(s.sayInOrder).toEqual(w.parts);
      expect(s.vat).toEqual(w.vat);
      expect(s.orderLabel).toBe(w.orderLabel);
    }
    expect(quoteWords({ ...polar, ...words("en") }).parts[0]).toBe("each wireless fridge sensor: five hundred and ninety shekels");
  });

  it("a price list that includes VAT: each unit price and the total with the VAT taken out", () => {
    const line: QuoteWordsLine = { sku: "S", name: "sensor", qty: 2, charge: "one_time", unitMinor: 11_800, totalMinor: 23_600 };
    const w = quoteWords({
      lines: [line], pricesIncludeTax: true, taxRateBp: 1800, discountBp: 0, oneTimeTotalMinor: 23_600, recurringTotalMinor: 0,
      oneTimeTaxMinor: 3_600, recurringTaxMinor: 0, period: "month", language: "en", ...digits,
    });
    expect(w.parts).toEqual(["each sensor: ₪100", "for 2 × sensor", "the total: ₪200"]);
    expect(w.vat.one_time_total_including_vat).toBe("₪236");
  });

  it("a discount is worded on the first total, in every order", () => {
    const line: QuoteWordsLine = { sku: "S", name: "sensor", qty: 3, charge: "one_time", unitMinor: 59_000, totalMinor: 177_000 };
    const q: QuoteWordsInput = {
      lines: [line], pricesIncludeTax: false, taxRateBp: 1800, discountBp: 1000, oneTimeTotalMinor: 187_974, recurringTotalMinor: 0,
      oneTimeTaxMinor: 28_674, recurringTaxMinor: 0, period: "month", language: "en", ...digits,
    };
    const w = quoteWords(q);
    expect(w.parts).toEqual(["each sensor: ₪590", "for 3 × sensor", "with the discount, the total: ₪1593"]);
    expect(w.sentence).toBe("Each sensor is ₪590. For 3 × sensor, with the discount, that's ₪1593.");
    expect(quoteWords({ ...q, order: "totals_then_items" }).parts[0]).toBe("with the discount, the total: ₪1593");
    expect(quoteWords({ ...q, language: "he" }).parts.at(-1)).toBe("אחרי ההנחה, סך הכול: ₪1593");
  });

  it("services only: their priced items are the main products; a zero-price item is in the set, not priced", () => {
    const lines: QuoteWordsLine[] = [
      inst,
      { sku: "VISIT", name: "site visit", qty: 2, charge: "one_time", unitMinor: 10_000, totalMinor: 20_000, service: true },
      { sku: "APP", name: "mobile app", qty: 1, charge: "one_time", unitMinor: 0, totalMinor: 0 },
    ];
    const w = quoteWords({
      lines, pricesIncludeTax: false, taxRateBp: 0, discountBp: 0, oneTimeTotalMinor: 45_000, recurringTotalMinor: 0, period: "month", language: "en", ...digits,
    });
    expect(w.parts).toEqual(["each installation: ₪250", "each site visit: ₪100", "for installation, 2 × site visit and 1 × mobile app", "the total: ₪450"]);
    expect(w.vat).toEqual({ applies: "no VAT", mention: "only if the buyer asks about VAT" });
  });

  it("Hebrew, digits", () => {
    const he: QuoteWordsLine[] = [
      { ...sensor, name: "חיישן" }, { ...hubOne, name: "רכזת" }, { ...hubRec, name: "רכזת" }, { ...inst, name: "התקנה" },
    ];
    const w = quoteWords({ ...polar, lines: he, language: "he", ...digits });
    expect(w.parts).toEqual(["כל חיישן: ₪590", "כל רכזת: ₪660, ועוד ₪90 לחודש", "עבור 3 × חיישן, 1 × רכזת והתקנה", "סך הכול חד-פעמי: ₪2680", "סך הכול לחודש: ₪90 לחודש"]);
    expect(w.sentence).toBe("כל חיישן עולה ₪590 וכל רכזת עולה ₪660, ועוד ₪90 לחודש. עבור 3 × חיישן, 1 × רכזת והתקנה, זה ₪2680 בתשלום חד-פעמי ו₪90 לחודש.");
  });

  it("totals first, monthly first, and an order that does not apply", () => {
    const first = quoteWords({ ...polar, order: "totals_then_items", ...digits });
    expect(first.order).toBe("totals_then_items");
    expect(first.parts).toEqual([
      "the one-time total: ₪2680", "the monthly total: ₪90 a month",
      "each wireless fridge sensor: ₪590", "each kitchen hub: ₪660, plus ₪90 a month",
      "for 3 × wireless fridge sensor, 1 × kitchen hub and installation",
    ]);
    expect(first.sentence.startsWith("For 3 × wireless fridge sensor, 1 × kitchen hub and installation, that's ₪2680 one time and ₪90 a month. Each")).toBe(true);
    expect(first.orderLabel).toBe("the totals, then the price logic: each main product's unit price, then the quantities");
    const monthly = quoteWords({ ...polar, order: "monthly_first", ...digits });
    expect(monthly.parts[0]).toBe("the monthly total: ₪90 a month");
    expect(monthly.parts.at(-1)).toBe("the one-time total: ₪2680");
    // Nothing monthly: monthly first is items first.
    expect(quoteWords({ ...polar, lines: [sensor], recurringTotalMinor: 0, recurringTaxMinor: 0, order: "monthly_first", ...digits }).order).toBe("items_then_totals");
  });

  it("beforeVat takes the VAT out of a list that includes it, and only then", () => {
    expect(beforeVat(11_800, { pricesIncludeTax: true, taxRateBp: 1800 })).toBe(10_000);
    expect(beforeVat(11_800, { pricesIncludeTax: false, taxRateBp: 1800 })).toBe(11_800);
    expect(beforeVat(11_800, { pricesIncludeTax: true, taxRateBp: 0 })).toBe(11_800);
  });
});

describe("quoteWords.priceParts: the same figures as labelled groups, in no order", () => {
  it("digits: each item with its price for the quantity, the unit prices, the quantities, the totals", () => {
    const w = quoteWords({ ...polar, ...digits });
    expect(w.priceParts).toEqual({
      lines: ["3 × wireless fridge sensor: ₪1770", "1 × kitchen hub: ₪660, plus ₪90 a month", "installation: ₪250"],
      unitPrices: ["each wireless fridge sensor: ₪590", "each kitchen hub: ₪660, plus ₪90 a month"],
      set: "for 3 × wireless fridge sensor, 1 × kitchen hub and installation",
      totals: ["the one-time total: ₪2680", "the monthly total: ₪90 a month"],
    });
    // The groups are the parts of the default order (plus each item's price), whatever the seller's order.
    for (const order of ["items_then_totals", "totals_then_items", "monthly_first"] as const) {
      const o = quoteWords({ ...polar, order, ...digits });
      expect(o.priceParts).toEqual(w.priceParts);
      expect([...o.priceParts.unitPrices, o.priceParts.set, ...o.priceParts.totals].sort()).toEqual([...o.parts].sort());
    }
    // Every amount in the groups is an amount phrase made (amounts).
    for (const p of [...w.priceParts.lines, ...w.priceParts.unitPrices, ...w.priceParts.totals]) {
      for (const m of p.matchAll(/₪\d+(?:\.\d+)?/g)) expect(w.amounts.has(m[0])).toBe(true);
    }
  });

  it("words, both VAT bases: a line's price on the basis amounts_said gives, as a unit price is", () => {
    const before = quoteWords({ ...polar, ...words("en") });
    expect(before.priceParts.lines).toEqual([
      "three wireless fridge sensors: one thousand seven hundred and seventy shekels",
      "one kitchen hub: six hundred and sixty shekels, plus ninety shekels a month",
      "installation: two hundred and fifty shekels",
    ]);
    const incl = quoteWords({ ...polar, ...digits, sales: { amounts_said: "including_vat", mention_vat: "only_if_asked" } });
    expect(incl.priceParts.lines).toEqual(["3 × wireless fridge sensor: ₪2088.6", "1 × kitchen hub: ₪778.8, plus ₪106.2 a month", "installation: ₪295"]);
    expect(incl.priceParts.unitPrices[0]).toBe("each wireless fridge sensor: ₪696.2");
    expect(incl.priceParts.totals).toEqual(["the one-time total: ₪3162.4", "the monthly total: ₪106.2 a month"]);
    // mention_vat always: the basis is the totals' last part.
    const always = quoteWords({ ...polar, ...digits, sales: { amounts_said: "before_vat", mention_vat: "always" } });
    expect(always.priceParts.totals.at(-1)).toBe(always.parts.at(-1));
  });

  it("a price list that includes VAT, a discount, a free item, Hebrew", () => {
    const line: QuoteWordsLine = { sku: "S", name: "sensor", qty: 2, charge: "one_time", unitMinor: 11_800, totalMinor: 23_600 };
    const app: QuoteWordsLine = { sku: "APP", name: "mobile app", qty: 1, charge: "one_time", unitMinor: 0, totalMinor: 0 };
    const w = quoteWords({
      lines: [line, app], pricesIncludeTax: true, taxRateBp: 1800, discountBp: 1000, oneTimeTotalMinor: 21_240, recurringTotalMinor: 0,
      oneTimeTaxMinor: 3_240, recurringTaxMinor: 0, period: "month", language: "en", ...digits,
    });
    expect(w.priceParts.lines).toEqual(["2 × sensor: ₪200", "1 × mobile app: included"]);
    expect(w.priceParts.totals).toEqual(["with the discount, the total: ₪180"]);
    const he = quoteWords({ ...polar, lines: [{ ...sensor, name: "חיישן" }, { ...app, name: "אפליקציה" }], recurringTotalMinor: 0, recurringTaxMinor: 0, language: "he", ...digits });
    expect(he.priceParts.lines).toEqual(["3 × חיישן: ₪1770", "1 × אפליקציה: כלול"]);
  });

  it("nothing to pay: free of charge, no basis", () => {
    const app: QuoteWordsLine = { sku: "APP", name: "mobile app", qty: 1, charge: "one_time", unitMinor: 0, totalMinor: 0 };
    const w = quoteWords({ lines: [app], pricesIncludeTax: false, taxRateBp: 1800, discountBp: 0, oneTimeTotalMinor: 0, recurringTotalMinor: 0, period: "month", language: "en", ...digits, sales: { amounts_said: "before_vat", mention_vat: "always" } });
    expect(w.priceParts).toEqual({ lines: ["1 × mobile app: included"], unitPrices: [], set: "for 1 × mobile app", totals: ["free of charge"] });
  });
});
