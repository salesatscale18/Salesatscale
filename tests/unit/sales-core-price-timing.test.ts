/**
 * Sales settings, step 4: `unit_prices_when` (lib/sales-core/settings.ts) on the price path. The defaults (absent, or
 * `second_ask` stored) are today's steps and today's rule text, byte for byte.
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_SALES_SETTINGS, PRICE_ASKED_AGAIN, PRICE_BEFORE_QUOTE, priceAskedAgainRule, priceAskStep, priceBeforeQuoteRule, UNIT_PRICES_FROM_ASK, unitPricesFromAsk,
} from "@/lib/sales-core";
import { LEAN_STAGE_SWAPS, leanStageSwaps } from "@/lib/voice-guarded/lean-stage";
import { leanV2Swaps, LEAN_V2_SWAPS } from "@/lib/voice-guarded/lean";

const MISSING = ["Number of sites", "how many wireless fridge sensor"];

describe("unit_prices_when: the default is today's behaviour", () => {
  it("priceAskStep: absent and second_ask give today's steps", () => {
    expect(DEFAULT_SALES_SETTINGS.unit_prices_when).toBe("second_ask");
    expect(unitPricesFromAsk()).toBe(UNIT_PRICES_FROM_ASK);
    expect(unitPricesFromAsk("second_ask")).toBe(UNIT_PRICES_FROM_ASK);
    for (const asks of [1, 2, 3, 7]) {
      expect(priceAskStep(asks, MISSING, "second_ask")).toEqual(priceAskStep(asks, MISSING));
      expect(priceAskStep(asks, [], "second_ask")).toEqual({ kind: "quote" });
    }
    expect(priceAskStep(1, MISSING)).toEqual({ kind: "ask_missing", missing: MISSING });
    expect(priceAskStep(2, MISSING)).toEqual({ kind: "unit_prices", missing: MISSING });
  });

  it("the generated rule lines: absent and second_ask are today's rules, byte for byte", () => {
    expect(priceBeforeQuoteRule()).toEqual(PRICE_BEFORE_QUOTE);
    expect(priceBeforeQuoteRule(DEFAULT_SALES_SETTINGS, "second_ask")).toEqual(PRICE_BEFORE_QUOTE);
    expect(priceAskedAgainRule(undefined, "second_ask")).toEqual(PRICE_ASKED_AGAIN);
    expect(priceAskedAgainRule(DEFAULT_SALES_SETTINGS, DEFAULT_SALES_SETTINGS.unit_prices_when)).toEqual(PRICE_ASKED_AGAIN);
    expect(PRICE_BEFORE_QUOTE.text).toBe(
      "When the buyer asks the price and there is no quote yet: if you have what the quote needs, say you will give the exact price in a moment and make the quote right away. If something it needs is missing (a field still missing for a quote, or how many of an item), ask for exactly that, in your own words, saying it is so you can give them the price.",
    );
  });

  it("a call's swaps and stage lines at the defaults are today's", () => {
    expect(leanStageSwaps()).toBe(LEAN_STAGE_SWAPS);
    expect(leanStageSwaps("second_ask")).toEqual(LEAN_STAGE_SWAPS);
    expect(leanV2Swaps(DEFAULT_SALES_SETTINGS)).toEqual(LEAN_V2_SWAPS);
  });
});
