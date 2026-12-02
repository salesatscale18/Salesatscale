/**
 * Q (call wiring v2, test calls): "how we present a quote", the seller's setting (playbook.quotePresentation, read with
 * lib/agent/quote-presentation.ts quotePresentationOf). The order builds say_this and the model's say_in_order (results as
 * data, owner, 1 Dec 2026); the note goes on the result as data, never read aloud.
 */
import { describe, expect, it } from "vitest";
import { quotePresentationForCall, quoteSpokenText, type SpokenInput, type SpokenLine } from "@/lib/voice-guarded/quote-spoken";
import { framedQuoteForModel } from "@/lib/voice-guarded/quote-framing";

const sensor: SpokenLine = { sku: "SNS-200", name: "Wireless fridge sensor", plainName: "wireless fridge sensor", qty: 4, recurring: false, unitMinor: 59_000, totalMinor: 236_000 };
const hubOne: SpokenLine = { sku: "GW-10", name: "Site gateway", plainName: "kitchen hub", qty: 2, recurring: false, unitMinor: 66_000, totalMinor: 132_000 };
const hubRec: SpokenLine = { sku: "GW-10", name: "Site gateway", plainName: "kitchen hub", qty: 2, recurring: true, unitMinor: 9_000, totalMinor: 18_000 };
const q: SpokenInput = {
  currency: "ILS", pricesIncludeTax: false, taxRateBp: 1800, discountBp: 0, period: "month", deliveryBy: "by about 10 December", language: "en",
  lines: [sensor, hubOne, hubRec], oneTimeTotalMinor: 434_240, recurringTotalMinor: 21_240,
};
const ITEMS = "four wireless fridge sensors at five hundred and ninety shekels each, one time; and two kitchen hubs at six hundred and sixty shekels each, one time, plus ninety shekels a month each.";
const TAIL = "Delivery by about 10 December. The exact figures are in the chat.";

describe("Q: the three orders", () => {
  it("items_then_totals (the default, and absent): each item, then the totals last", () => {
    const want = `Four wireless fridge sensors at five hundred and ninety shekels each, one time, and two kitchen hubs at six hundred and sixty shekels each, one time, plus ninety shekels a month each. These prices are before VAT. That's four thousand three hundred and forty-two shekels today and two hundred and twelve shekels a month, including VAT. ${TAIL}`;
    expect(quoteSpokenText(q).sayThis).toBe(want);
    expect(quoteSpokenText({ ...q, order: "items_then_totals" }).sayThis).toBe(want);
  });

  it("totals_then_items: the totals first, then item by item", () => {
    expect(quoteSpokenText({ ...q, order: "totals_then_items" }).sayThis).toBe(
      `That's four thousand three hundred and forty-two shekels today and two hundred and twelve shekels a month, including VAT. Item by item: ${ITEMS.replace("; and", ", and")} These prices are before VAT. ${TAIL}`,
    );
  });

  it("monthly_first: the monthly total first, the items, then what is paid today; with nothing monthly, as the default", () => {
    const s = quoteSpokenText({ ...q, order: "monthly_first" });
    expect(s.sayThis).toBe(
      `That's two hundred and twelve shekels a month, including VAT. Item by item: ${ITEMS.replace("; and", ", and")} These prices are before VAT. And four thousand three hundred and forty-two shekels today, including VAT, one time. ${TAIL}`,
    );
    // The same amounts in every order.
    expect(new Set(s.allowed)).toEqual(new Set(quoteSpokenText(q).allowed));
    const once = { ...q, lines: [sensor], oneTimeTotalMinor: 278_480, recurringTotalMinor: 0 };
    expect(quoteSpokenText({ ...once, order: "monthly_first" }).sayThis).toBe(quoteSpokenText(once).sayThis);
  });

  it("Hebrew: totals first", () => {
    const s = quoteSpokenText({ ...q, language: "he", order: "totals_then_items" }).sayThis;
    expect(s).toMatch(/^זה ארבעת אלפים שלוש מאות ארבעים ושניים שקלים היום ומאתיים ושנים עשר שקלים לחודש, כולל מע״מ\. פירוט: ארבע יחידות wireless fridge sensor/);
  });
});

/** The two items as say_in_order lists them (one entry each). */
const SENSORS = "four wireless fridge sensors at five hundred and ninety shekels each, one time";
const HUBS = "two kitchen hubs at six hundred and sixty shekels each, one time, plus ninety shekels a month each";
const TODAY = "the total today: four thousand three hundred and forty-two shekels, including VAT";
const MONTHLY = "the monthly total: two hundred and twelve shekels a month, including VAT";
const BEFORE_VAT = "these prices are before VAT";

describe("Results as data: say_in_order, ONE list in the seller's order", () => {
  it("items_then_totals (the default): each item first, then the totals last", () => {
    const s = quoteSpokenText(q);
    expect(s.sayInOrder).toEqual([SENSORS, HUBS, BEFORE_VAT, TODAY, MONTHLY]);
    expect(s.orderLabel).toBe("items, then totals");
    expect(s.deliveryBy).toBe("by about 10 December");
  });

  it("totals_then_items: the totals first, then each item", () => {
    const s = quoteSpokenText({ ...q, order: "totals_then_items" });
    expect(s.sayInOrder).toEqual([TODAY, MONTHLY, SENSORS, HUBS, BEFORE_VAT]);
    expect(s.orderLabel).toBe("totals, then items");
  });

  it("monthly_first: the monthly total, the items, then the total today; nothing monthly: items first", () => {
    const s = quoteSpokenText({ ...q, order: "monthly_first" });
    expect(s.sayInOrder).toEqual([MONTHLY, SENSORS, HUBS, BEFORE_VAT, TODAY]);
    expect(s.orderLabel).toBe("monthly total, then items, then the total today");
    const once = quoteSpokenText({ ...q, lines: [sensor], oneTimeTotalMinor: 278_480, recurringTotalMinor: 0, order: "monthly_first" });
    expect(once.orderLabel).toBe("items, then totals");
    expect(once.sayInOrder).toEqual([SENSORS, BEFORE_VAT, "the total today: two thousand seven hundred and eighty-five shekels, including VAT"]);
  });

  it("every totals phrase stands in the list word for word (the reply checks are unchanged); a discount names the first total", () => {
    for (const order of ["items_then_totals", "totals_then_items", "monthly_first"] as const) {
      const s = quoteSpokenText({ ...q, order });
      for (const t of s.totals) expect(s.sayInOrder.some((e) => e.includes(t))).toBe(true);
      expect(s.sayInOrder.join(" ")).not.toMatch(/\d/);
    }
    const d = quoteSpokenText({ ...q, discountBp: 1000, order: "totals_then_items" });
    expect(d.sayInOrder[0]).toMatch(/^with the discount, the total today: /);
    expect(d.sayInOrder[1]).toMatch(/^the monthly total: /);
  });

  it("Hebrew: labelled totals in Hebrew, in the seller's order", () => {
    const s = quoteSpokenText({ ...q, language: "he", order: "totals_then_items" });
    expect(s.sayInOrder[0]).toBe("סך הכול היום: ארבעת אלפים שלוש מאות ארבעים ושניים שקלים, כולל מע״מ");
    expect(s.sayInOrder[1]).toBe("סך הכול לחודש: מאתיים ושנים עשר שקלים לחודש, כולל מע״מ");
    expect(s.sayInOrder[2]).toMatch(/^ארבע יחידות wireless fridge sensor/);
  });
});

describe("Q: the setting as a call reads it", () => {
  it("absent: the default; the note trimmed, on the result as data (never read aloud), never in say_this", () => {
    expect(quotePresentationForCall({})).toEqual({ order: "items_then_totals" });
    const p = quotePresentationForCall({ quotePresentation: { order: "totals_then_items", note: "  Always mention   the free installation. " } });
    expect(p).toEqual({ order: "totals_then_items", note: "Always mention the free installation." });
    const s = quoteSpokenText({ ...q, order: p.order });
    expect(s.sayThis).not.toContain("free installation");
    const r = framedQuoteForModel({ ok: true, quote: "Q-1 v1", status: "ready" }, s, { note: p.note });
    expect(r.seller_note).toEqual({ text: "Always mention the free installation.", read_aloud: false });
    expect(r.order).toBe("totals, then items");
    expect(framedQuoteForModel({ ok: true }, s)).not.toHaveProperty("seller_note");
  });
});
