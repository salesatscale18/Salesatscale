/**
 * The shared sales rules (lib/sales-core) and the call's side of the price rules (lib/voice-guarded/price-question.ts,
 * unit-prices.ts). Pure; no model, no database.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import type { PriceListEntry } from "@/db/schema";
import { CALLBACK_WHEN_STUCK, DEFAULT_SALES_SETTINGS, PRICE_ASKED_AGAIN, PRICE_BEFORE_QUOTE, PriceAskCounter, priceAskStep, ruleLine, SALES_RULES, TOO_EXPENSIVE_VALUE_FIRST, UNIT_PRICES_FROM_ASK } from "@/lib/sales-core";
import { PRICE_NEXT, priceQuestionResult } from "@/lib/voice-guarded/price-question";
import { beforeVat, unitPricesBeforeVat } from "@/lib/voice-guarded/unit-prices";
import { dealStateContract } from "@/lib/voice-guarded/result-contract";

describe("the shared rules", () => {
  it("four rules, each with a stable key and its text (snapshot)", () => {
    expect(SALES_RULES.map((r) => r.key)).toEqual(["price_before_quote", "price_asked_again", "callback_when_stuck", "too_expensive_value_first"]);
    expect(SALES_RULES.map(ruleLine)).toMatchInlineSnapshot(`
      [
        "- Price before the quote: When the buyer asks the price and there is no quote yet: if you have what the quote needs, say you will give the exact price in a moment and make the quote right away. If something it needs is missing (a field still missing for a quote, or how many of an item), ask for exactly that, in your own words, saying it is so you can give them the price.",
        "- Price asked again: Asked again without that information: you may give the unit prices (each item and any monthly fee; they are before VAT, and VAT is not mentioned unless the buyer asks) and briefly how the total is built; never refuse or stall a buyer who wants to move ahead. Unit prices only from a tool result, never from memory or these instructions.",
        "- Callback when stuck: When the conversation hits a wall and going on without a person would likely lose the sale (the same objection after its steps are used up, clear frustration, or a question with no approved answer that blocks the sale), offer a call back from someone on the team; book it (request_callback) only if the buyer agrees. The seller's own hand-over rule (playbook) comes first. A question with no approved answer: say you will check (ask_team, silent), keep going, and offer the callback only if that answer blocks the sale.",
        "- Too expensive: the value case first: When the buyer says the price is too high: first find which kind of concern it is. Then make the value case: set the price against what the problem costs them, in their own numbers or approved information (another offer: what this price includes that the other may not). Only if they still object after that, a smaller first step or a discount as a trade. A buyer who asks for a discount or a smaller option may get the trade at once. A seller's own card replaces this order.",
      ]
    `);
  });

  it("channel-neutral: no call or chat wording, no product named", () => {
    for (const r of SALES_RULES) {
      for (const word of ["this call", "on the call", "spoken", "chat", "message", "sensor", "fridge", " site"]) expect(r.text, `${r.key}: ${word}`).not.toContain(word);
    }
  });

  it("the README lists every rule by its key and text", () => {
    const readme = readFileSync(new URL("../../lib/sales-core/README.md", import.meta.url), "utf8");
    for (const r of [PRICE_BEFORE_QUOTE, PRICE_ASKED_AGAIN, CALLBACK_WHEN_STUCK, TOO_EXPENSIVE_VALUE_FIRST]) {
      expect(readme, r.key).toContain(`\`${r.key}\``);
      expect(readme, r.key).toContain(r.text);
    }
  });
});

describe("price questions (server side)", () => {
  it("priceAskStep: nothing missing → quote; first ask → ask for it; from the second → unit prices", () => {
    expect(UNIT_PRICES_FROM_ASK).toBe(2);
    expect(priceAskStep(1, [])).toEqual({ kind: "quote" });
    expect(priceAskStep(3, [" ", ""])).toEqual({ kind: "quote" });
    expect(priceAskStep(1, ["Number of sites", "Number of sites"])).toEqual({ kind: "ask_missing", missing: ["Number of sites"] });
    expect(priceAskStep(2, ["Number of sites"])).toEqual({ kind: "unit_prices", missing: ["Number of sites"] });
    expect(priceAskStep(5, ["Number of sites"])).toEqual({ kind: "unit_prices", missing: ["Number of sites"] });
  });

  it("PriceAskCounter: one ask per buyer line, however often it is recorded", () => {
    const c = new PriceAskCounter();
    expect(c.count).toBe(0);
    expect(c.ask(-1)).toBe(1);
    expect(c.ask(-1)).toBe(1);
    expect(c.ask(3)).toBe(2);
    expect(c.ask(3)).toBe(2);
    expect(c.ask(2)).toBe(2);
    expect(c.ask(7)).toBe(3);
  });

  it("priceQuestionResult: what each step carries, and the unit prices read only on a second ask", () => {
    let read = 0;
    const prices = () => {
      read++;
      return { items: [{ item: "hub", per: "site", price: "ten dollars" }], vat: "no VAT applies", total_built_from: "x" };
    };
    expect(priceQuestionResult(1, [], prices)).toEqual({ facts: { asks: 1 }, next: PRICE_NEXT.quote });
    expect(priceQuestionResult(1, ["Number of sites"], prices)).toEqual({ facts: { asks: 1, missing: ["Number of sites"] }, next: "ask for Number of sites in your own words, so you can give the price" });
    expect(read).toBe(0);
    expect(priceQuestionResult(2, ["Number of sites", "how many hub"], prices)).toEqual({
      facts: { asks: 2, missing: ["Number of sites", "how many hub"], unit_prices: prices() },
      next: PRICE_NEXT.unitPrices(["Number of sites", "how many hub"]),
    });
    // No price list: the ask for what is missing stands.
    expect(priceQuestionResult(2, ["Number of sites"], () => null)).toEqual({ facts: { asks: 2, missing: ["Number of sites"] }, next: PRICE_NEXT.ask(["Number of sites"]) });
  });

  it("on the result contract: the price question in facts, its action first in next", () => {
    const c = dealStateContract({ ok: true, saved: [], recorded: ["price_asked"], price_question: { asks: 1, missing: ["Number of sites"] }, next: [PRICE_NEXT.ask(["Number of sites"])] }, { replyNeeded: true });
    expect(c.facts.price_question).toEqual({ asks: 1, missing: ["Number of sites"] });
    expect(c.next).toEqual([PRICE_NEXT.ask(["Number of sites"]), "continue the conversation"]);
  });
});

describe("unit prices before VAT", () => {
  const entry = (sku: string, e: Partial<PriceListEntry>): PriceListEntry => ({
    id: sku, accountId: "a", priceListId: "l", sku, oneTimeCharged: false, oneTimeMinor: null, oneTimeTiers: [], recurringCharged: false, recurringMinor: null,
    recurringPeriod: null, recurringTiers: [], customPricingFromQty: null, ...e,
  });
  const items = [
    { sku: "S", name: "Sensor", plainName: "fridge sensor", unit: "device", active: true },
    { sku: "H", name: "Hub", plainName: null, unit: "site", active: true },
    { sku: "OLD", name: "Old", unit: "device", active: false },
    { sku: "X", name: "Not sold here", unit: "device", active: true },
  ];
  const entries = [
    entry("S", { oneTimeCharged: true, oneTimeMinor: 59_000, oneTimeTiers: [{ minQty: 10, priceMinor: 55_000 }] }),
    entry("H", { oneTimeCharged: true, oneTimeMinor: null, recurringCharged: true, recurringMinor: 9_000, recurringPeriod: "year" }),
    entry("OLD", { oneTimeCharged: true, oneTimeMinor: 100 }),
  ];

  it("before VAT, in words, by plain name, with the period of a fee; inactive and unsold items left out", () => {
    // volume_prices always: every tier (the default, when_relevant, gives none here: no quantity known; plan step 5).
    expect(unitPricesBeforeVat(items, entries, { currency: "ILS", pricesIncludeTax: false, taxRateBp: 1800 }, "en", { ...DEFAULT_SALES_SETTINGS, volume_prices: "always" })).toEqual({
      items: [
        { item: "fridge sensor", per: "device", price: "five hundred and ninety shekels", volume: ["from ten: five hundred and fifty shekels"] },
        { item: "Hub", per: "site", price: "priced by the seller on request", fee: "ninety shekels a year" },
      ],
      total_built_from: "each item's unit price times how many (fridge sensor: per device; Hub: per site), plus the fees for each period",
      vat: "the prices above are before VAT; VAT 18% is added on the quote. Mention VAT only if the buyer asks about it",
    });
  });

  it("owner, 4 Dec 2026: what is said has no VAT words; the VAT stays as a fact (vat)", () => {
    const u = unitPricesBeforeVat(items, entries, { currency: "ILS", pricesIncludeTax: false, taxRateBp: 1800 }, "en")!;
    const { vat, ...said } = u;
    expect(JSON.stringify(said)).not.toMatch(/vat/i);
    expect(vat).toContain("VAT 18%");
    expect(PRICE_NEXT.unitPrices(["Number of sites"])).not.toMatch(/vat/i);
    const r = priceQuestionResult(2, ["Number of sites"], () => u);
    expect(r.facts.unit_prices).toBe(u);
    expect(Object.keys(r.facts)).not.toContain("unit_prices_before_vat");
  });

  it("a list that includes VAT: the VAT taken out; Hebrew words; nothing priced: null", () => {
    expect(beforeVat(11_800, { pricesIncludeTax: true, taxRateBp: 1800 })).toBe(10_000);
    expect(beforeVat(11_800, { pricesIncludeTax: false, taxRateBp: 1800 })).toBe(11_800);
    const he = unitPricesBeforeVat(items.slice(0, 1), [entry("S", { oneTimeCharged: true, oneTimeMinor: 11_800 })], { currency: "ILS", pricesIncludeTax: true, taxRateBp: 1800 }, "he");
    expect(he?.items).toEqual([{ item: "fridge sensor", per: "device", price: "מאה שקלים" }]);
    expect(unitPricesBeforeVat(items, [], { currency: "ILS", pricesIncludeTax: false, taxRateBp: 0 }, "en")).toBeNull();
  });
});
