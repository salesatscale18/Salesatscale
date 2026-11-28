/**
 * Q (call wiring v2, test calls): "how we present a quote", the seller's setting (playbook.quotePresentation, read with
 * lib/agent/quote-presentation.ts quotePresentationOf). The order builds say_this; the note goes into the guidance only.
 */
import { describe, expect, it } from "vitest";
import { presentationNoteLine, quotePresentationForCall, quoteSpokenText, type SpokenInput, type SpokenLine } from "@/lib/voice-guarded/quote-spoken";
import { framedQuoteMessage } from "@/lib/voice-guarded/quote-framing";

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

describe("Q: the setting as a call reads it", () => {
  it("absent: the default; the note trimmed into the guidance line, never in say_this", () => {
    expect(quotePresentationForCall({})).toEqual({ order: "items_then_totals" });
    const p = quotePresentationForCall({ quotePresentation: { order: "totals_then_items", note: "  Always mention   the free installation. " } });
    expect(p).toEqual({ order: "totals_then_items", note: "Always mention the free installation." });
    expect(presentationNoteLine(p)).toBe("The seller's own instruction for presenting a quote (follow it in your own words; never read it out): \"Always mention the free installation.\"");
    expect(presentationNoteLine({ order: "items_then_totals" })).toBeNull();
    expect(framedQuoteMessage("Q-1 v1", "totals_then_items")).toContain("in your own words: the totals first, then each item with its price, then the delivery");
  });
});
