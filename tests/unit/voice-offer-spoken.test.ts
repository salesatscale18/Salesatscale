/**
 * check_offer's offer said as a quote is (lib/voice-guarded/offer-spoken.ts, result-contract.ts offerContract), with
 * the live Gemini test call of 3 Dec 2026: quote Q-1102 (6 sensors at 590, 2 gateways at 660 + 90 a month, 2
 * installations at 250), "too expensive, we only have 4,000", and check_offer's smaller first step 3 × SNS-200,
 * 1 × GW-10, 1 × INST-1 for 1 site: ₪3,162.40 including VAT today, ₪106.20 a month. The agent said "one thousand six
 * hundred and eighty shekels before VAT" (2,680 is right): the result gave no item prices, so it worked one out.
 * Pure (the engine wiring: tests/integration/voice-call-fixes-dec3.test.ts).
 */
import { describe, expect, it } from "vitest";
import { priceWithList, type EngineEntry, type EngineItem } from "@/lib/pricing/engine";
import { offerSpokenText } from "@/lib/voice-guarded/offer-spoken";
import { OFFER_MADE_NEXT, OFFER_SAID_NEXT, offerContract, toContract } from "@/lib/voice-guarded/result-contract";
import { IMPERATIVE_SENTENCE } from "@/lib/voice-guarded/results-data";

const items: EngineItem[] = [
  { sku: "SNS-200", name: "Wireless fridge sensor", unit: "device", kind: "product", active: true },
  { sku: "GW-10", name: "Site gateway", unit: "site", kind: "product", active: true },
  { sku: "INST-1", name: "Installation", unit: "site", kind: "service", active: true },
];
const entry = (e: Partial<EngineEntry> & { sku: string }): EngineEntry => ({
  oneTimeCharged: false, oneTimeMinor: null, oneTimeTiers: [], recurringCharged: false, recurringMinor: null, recurringPeriod: null, recurringTiers: [], customPricingFromQty: null, ...e,
}) as EngineEntry;
const entries = [
  entry({ sku: "SNS-200", oneTimeCharged: true, oneTimeMinor: 59_000, oneTimeTiers: [{ minQty: 10, priceMinor: 55_000 }] }),
  entry({ sku: "GW-10", oneTimeCharged: true, oneTimeMinor: 66_000, recurringCharged: true, recurringMinor: 9_000, recurringPeriod: "month" }),
  entry({ sku: "INST-1", oneTimeCharged: true, oneTimeMinor: 25_000 }),
];
const priced = priceWithList({
  items, entries, priceList: { currency: "ILS", pricesIncludeTax: false, taxRateBp: 1800 },
  lines: [{ sku: "SNS-200", qty: 3 }, { sku: "GW-10", qty: 1 }], sites: 1, discountBp: 0, maxDiscountBp: 10_000,
  autoAdd: [{ kind: "auto_add", sku: "INST-1", whenAnyOf: ["GW-10"], qty: "sites", removable: true }] as never, removedByBuyer: [],
});
if (!priced.ok) throw new Error("not priced");
const record = { percentBp: 0, after: { todayMinor: 316_240, recurringMinor: 10_620 } };
const plainNames = new Map([["SNS-200", "fridge sensor"], ["GW-10", "gateway"], ["INST-1", "installation"]]);

/** check_offer's result as the model got it (results as data), its record left out. */
const result = {
  ok: true, quote: "Q-1102 v1", price_basis: "Prices are before VAT; VAT 18% is added on the quote.",
  now: { total_today_including_vat: "₪6,513.00", recurring_total_including_vat: "₪212.40/month" },
  offer: {
    offer_id: "OF-1a2b3c", trade: "smaller_start", place: "offer 1 of 3 in the seller's order",
    terms: "A smaller first step: 3 × SNS-200, 1 × GW-10, 1 × INST-1 for 1 site. No discount; the rest can follow later.",
    lines: [{ sku: "SNS-200", qty: 3 }, { sku: "GW-10", qty: 1 }, { sku: "INST-1", qty: 1 }], sites: 1, discount_percent: 0,
    totals: {
      subtotal_before_vat: "₪2,680.00", vat_rate: "18%", vat_amount: "₪482.40", total_today_including_vat: "₪3,162.40",
      recurring_before_vat: "₪90.00/month", recurring_vat_amount: "₪16.20/month", recurring_total_including_vat: "₪106.20/month",
    },
    saving_today_including_vat: "₪3,350.60",
  },
  tried: "smaller_start", fits: true, accept_with: { offer: "OF-1a2b3c", lines: [{ sku: "SNS-200", qty: 3 }, { sku: "GW-10", qty: 1 }], sites: 1, discount_percent: 0 },
  if_declined: "check_offer next", beyond_this: "create_quote offer null goes to the seller for approval", reply_language: "en",
};

describe("check_offer's offer, item by item (the 3 Dec 2026 smaller first step)", () => {
  it("the priced lines are the offer's own: 2,680 before VAT, 3,162.40 today, 106.20 a month", () => {
    expect(priced.oneTime.totalMinor - priced.oneTime.taxMinor).toBe(268_000);
    expect(priced.oneTime.totalMinor).toBe(316_240);
    expect(priced.recurring.totalMinor).toBe(10_620);
  });

  it("each item by plain name with its quantity and unit price, before VAT once, then the totals; no amount to work out", () => {
    const s = offerSpokenText(priced, { record, plainNames, language: "en" })!;
    expect(s).not.toBeNull();
    expect(s.sayInOrder).toEqual([
      "three fridge sensors at five hundred and ninety shekels each, one time",
      "one gateway at six hundred and sixty shekels, one time, plus ninety shekels a month",
      "one installation at two hundred and fifty shekels, one time",
      "these prices are before VAT",
      "the total today: three thousand one hundred and sixty-two shekels, including VAT",
      "the monthly total: one hundred and six shekels a month, including VAT",
    ]);
    expect(s.linesSpoken).toEqual([
      { item: "fridge sensor", qty: 3, unit_price_say: "five hundred and ninety shekels each, one time", total_say: "one thousand seven hundred and seventy shekels, one time" },
      { item: "gateway", qty: 1, unit_price_say: "six hundred and sixty shekels, one time, plus ninety shekels a month", total_say: "six hundred and sixty shekels one time, plus ninety shekels a month" },
      { item: "installation", qty: 1, unit_price_say: "two hundred and fifty shekels, one time", total_say: "two hundred and fifty shekels, one time" },
    ]);
    // Never the wrong subtotal of the live call.
    expect(JSON.stringify(s)).not.toMatch(/one thousand six hundred and eighty/);
  });

  it("totals that are not the offer's own: nothing said from here", () => {
    expect(offerSpokenText(priced, { record: { percentBp: 0, after: { todayMinor: 316_241, recurringMinor: 10_620 } }, plainNames, language: "en" })).toBeNull();
  });

  it("the contract: facts.offer.lines are the items, its totals (before VAT, VAT, today, recurring) stay; say gives the parts in order", () => {
    const s = offerSpokenText(priced, { record, plainNames, language: "en" })!;
    const c = toContract("check_offer", result, { ok: true, held: false, replyNeeded: true, offerSpoken: s })!;
    expect(Object.keys(c)).toEqual(["facts", "say", "next"]);
    const offer = c.facts.offer as Record<string, unknown>;
    expect(offer.lines).toEqual(s.linesSpoken);
    expect(offer.lines_basis).toBe("Item prices are before VAT; the totals include VAT.");
    expect(offer.totals).toEqual(result.offer.totals);
    expect((offer.totals as Record<string, string>).subtotal_before_vat).toBe("₪2,680.00");
    // accept_with keeps the SKUs create_quote takes.
    expect(c.facts.accept_with).toEqual(result.accept_with);
    expect(c.say).toEqual({ order: "the offer, then items, then totals", parts: s.sayInOrder, then: "one closing question" });
    expect(c.next).toEqual([...OFFER_SAID_NEXT]);
    expect(JSON.stringify(c)).not.toMatch(IMPERATIVE_SENTENCE);
    // Without the items (not priced here): as before, the figures as the tool gives them, no say.
    expect(offerContract(result, null)).toEqual({ facts: result, next: [...OFFER_MADE_NEXT] });
  });

  it("Hebrew: the same parts in Hebrew", () => {
    const s = offerSpokenText(priced, { record, plainNames: new Map([["SNS-200", "חיישן"], ["GW-10", "רכזת"], ["INST-1", "התקנה"]]), language: "he" })!;
    expect(s.sayInOrder).toHaveLength(6);
    expect(s.sayInOrder.at(-2)).toMatch(/^סך הכול היום: /);
  });
});
