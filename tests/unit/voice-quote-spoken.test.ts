/**
 * C1 (call wiring v2, test calls; owner's live test call, 28 Nov 2026): the spoken quote item by item with unit prices
 * as charged, the totals LAST, then delivery and "the exact figures are in the chat"; any catalog; English and Hebrew.
 * C2: the same data as fixed phrases per line (lines_spoken) and the amount phrases (say_exactly).
 */
import { describe, expect, it } from "vitest";
import { MAX_FULL_ITEMS, quoteSpokenText, type SpokenInput, type SpokenLine } from "@/lib/voice-guarded/quote-spoken";

const sensor: SpokenLine = { sku: "SNS-200", name: "Wireless fridge sensor", plainName: "wireless fridge sensor", qty: 4, recurring: false, unitMinor: 59_000, totalMinor: 236_000 };
const hubOne: SpokenLine = { sku: "GW-10", name: "Site gateway", plainName: "kitchen hub", qty: 2, recurring: false, unitMinor: 66_000, totalMinor: 132_000 };
const hubRec: SpokenLine = { sku: "GW-10", name: "Site gateway", plainName: "kitchen hub", qty: 2, recurring: true, unitMinor: 9_000, totalMinor: 18_000 };
const inst: SpokenLine = { sku: "INST-1", name: "Installation", plainName: "installation", qty: 2, recurring: false, unitMinor: 25_000, totalMinor: 50_000 };

const base: Omit<SpokenInput, "lines" | "oneTimeTotalMinor" | "recurringTotalMinor"> = {
  currency: "ILS", pricesIncludeTax: false, taxRateBp: 1800, discountBp: 0, period: "month", deliveryBy: "by about 10 December", language: "en",
};
// 4 sensors + 2 hubs + 2 installations: 2,360 + 1,320 + 500 = 4,180 before VAT; × 1.18 = 4,932.40; monthly 180 × 1.18 = 212.40.
const three: SpokenInput = { ...base, lines: [sensor, hubOne, hubRec, inst], oneTimeTotalMinor: 493_240, recurringTotalMinor: 21_240 };

describe("C1: the spoken quote, per-item prices first, totals last (test calls)", () => {
  it("3 items, mixed one-time and recurring, an auto-added installation named with its price; before VAT said once", () => {
    const s = quoteSpokenText(three);
    expect(s.sayThis).toBe(
      "Four wireless fridge sensors at five hundred and ninety shekels each, one time; two kitchen hubs at six hundred and sixty shekels each, one time, plus ninety shekels a month each; and two installations at two hundred and fifty shekels each, one time. "
      + "These prices are before VAT. That's four thousand nine hundred and thirty-two shekels today and two hundred and twelve shekels a month, including VAT. Delivery by about 10 December. The exact figures are in the chat.",
    );
    // The totals come after every item price.
    const lastItem = s.sayThis.indexOf("two hundred and fifty shekels each");
    expect(s.sayThis.indexOf("today")).toBeGreaterThan(lastItem);
    expect(s.sayThis.match(/before VAT/g)).toHaveLength(1);
    expect(s.totals).toEqual(["four thousand nine hundred and thirty-two shekels", "two hundred and twelve shekels"]);
    expect(s.sayExactly).toEqual([
      "five hundred and ninety shekels", "six hundred and sixty shekels", "ninety shekels", "two hundred and fifty shekels",
      "four thousand nine hundred and thirty-two shekels", "two hundred and twelve shekels",
    ]);
  });

  it("1 item, quantity one: no 'each'", () => {
    const s = quoteSpokenText({ ...base, lines: [{ ...sensor, qty: 1, totalMinor: 59_000 }], oneTimeTotalMinor: 69_620, recurringTotalMinor: 0 });
    expect(s.sayThis).toBe(
      "One wireless fridge sensor at five hundred and ninety shekels, one time. These prices are before VAT. That's six hundred and ninety-six shekels today, including VAT. Delivery by about 10 December. The exact figures are in the chat.",
    );
  });

  it("a free line says free, never zero; a subscription-only line says a month", () => {
    const free: SpokenLine = { ...inst, unitMinor: 0, totalMinor: 0 };
    const s = quoteSpokenText({ ...base, lines: [hubRec, free], oneTimeTotalMinor: 0, recurringTotalMinor: 21_240 });
    expect(s.sayThis).toBe(
      "Two kitchen hubs at ninety shekels a month each, and two installations, free. These prices are before VAT. That's two hundred and twelve shekels a month, including VAT. Delivery by about 10 December. The exact figures are in the chat.",
    );
    expect(s.sayThis).not.toMatch(/zero/);
  });

  it(`6 items (more than ${MAX_FULL_ITEMS}): every item with its unit price in shorter words; the totals never dropped`, () => {
    const six: SpokenLine[] = [
      sensor, hubOne, hubRec, inst,
      { sku: "DOOR-1", name: "Door sensor", plainName: null, qty: 3, recurring: false, unitMinor: 12_000, totalMinor: 36_000 },
      { sku: "APP", name: "Monitoring app", plainName: "monitoring app", qty: 1, recurring: true, unitMinor: 4_900, totalMinor: 4_900 },
      { sku: "TRAIN", name: "Staff training", plainName: "staff training", qty: 1, recurring: false, unitMinor: 0, totalMinor: 0 },
    ];
    const s = quoteSpokenText({ ...base, lines: six, oneTimeTotalMinor: 535_720, recurringTotalMinor: 27_022 });
    expect(s.sayThis).toBe(
      "Four wireless fridge sensors, five hundred and ninety shekels each; two kitchen hubs, six hundred and sixty shekels each plus ninety shekels a month each; two installations, two hundred and fifty shekels each; three Door sensors, one hundred and twenty shekels each; one monitoring app, forty-nine shekels a month; and one staff training, free. "
      + "Prices before VAT. That's five thousand three hundred and fifty-seven shekels today and two hundred and seventy shekels a month, including VAT. Delivery by about 10 December. The exact figures are in the chat.",
    );
    expect(s.linesSpoken).toHaveLength(6);
  });

  it("prices including VAT (the card shows lines with VAT): no 'before VAT'; a discount is named before the totals", () => {
    const s = quoteSpokenText({ ...three, pricesIncludeTax: true, discountBp: 500 });
    expect(s.sayThis).not.toMatch(/before VAT/);
    expect(s.sayThis).toMatch(/\. With the discount, that's four thousand nine hundred and thirty-two shekels today/);
    expect(quoteSpokenText({ ...three, taxRateBp: 0 }).sayThis).not.toMatch(/VAT/);
  });

  it("Hebrew: the same order, amounts in words", () => {
    const s = quoteSpokenText({ ...three, language: "he", deliveryBy: "עד בערך 10 בדצמבר", lines: three.lines.map((l) => ({ ...l, plainName: { "SNS-200": "חיישן מקרר", "GW-10": "רכזת מטבח", "INST-1": "התקנה" }[l.sku] })) });
    expect(s.sayThis).toBe(
      "ארבע יחידות חיישן מקרר, חמש מאות ותשעים שקלים ליחידה בתשלום חד-פעמי; שתי יחידות רכזת מטבח, שש מאות ושישים שקלים ליחידה בתשלום חד-פעמי, ועוד תשעים שקלים לחודש ליחידה; ושתי יחידות התקנה, מאתיים וחמישים שקלים ליחידה בתשלום חד-פעמי. "
      + "המחירים ליחידה לפני מע״מ. זה ארבעת אלפים תשע מאות שלושים ושניים שקלים היום ומאתיים ושנים עשר שקלים לחודש, כולל מע״מ. אספקה עד בערך 10 בדצמבר. הסכומים המדויקים מופיעים בצ'אט.",
    );
  });
});

describe("C2: each line's price as fixed phrases (lines_spoken)", () => {
  it("unit price and line total per item, as charged; the basis said once", () => {
    const s = quoteSpokenText(three);
    expect(s.linesSpoken).toEqual([
      { item: "wireless fridge sensor", qty: 4, unit_price_say: "five hundred and ninety shekels each, one time", total_say: "two thousand three hundred and sixty shekels, one time" },
      { item: "kitchen hub", qty: 2, unit_price_say: "six hundred and sixty shekels each, one time, plus ninety shekels a month each", total_say: "one thousand three hundred and twenty shekels one time, plus one hundred and eighty shekels a month" },
      { item: "installation", qty: 2, unit_price_say: "two hundred and fifty shekels each, one time", total_say: "five hundred shekels, one time" },
    ]);
    expect(s.linesBasis).toBe("Item prices are before VAT; the totals in say_this include VAT.");
    expect(s.allowed).toEqual(expect.arrayContaining([...s.sayExactly, "two thousand three hundred and sixty shekels", "one hundred and eighty shekels"]));
  });
});
