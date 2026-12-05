/**
 * Sales settings, step 4: `unit_prices_when` (lib/sales-core/settings.ts) on the price path. The defaults (absent, or
 * `second_ask` stored) are today's steps and today's rule text, byte for byte.
 */
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_SALES_SETTINGS, PRICE_ASKED_AGAIN, PRICE_BEFORE_QUOTE, priceAskedAgainRule, priceAskStep, priceBeforeQuoteRule, ruleLine, UNIT_PRICES_FROM_ASK, unitPricesFromAsk,
  unitPricesVatClause,
} from "@/lib/sales-core";
import { LEAN_STAGE_SWAPS, leanStage, leanStageSwaps } from "@/lib/voice-guarded/lean-stage";
import { LEAN_PRICES_LINE, leanPricesLine, leanV2Swaps, LEAN_V2_SWAPS } from "@/lib/voice-guarded/lean";
import { PRICE_NEXT, priceQuestionResult } from "@/lib/voice-guarded/price-question";

const MISSING = ["Number of sites", "how many wireless fridge sensor"];
const WHENS = ["up_front", "second_ask", "with_quote_only"] as const;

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
    expect(leanPricesLine({ ...DEFAULT_SALES_SETTINGS })).toBe(LEAN_PRICES_LINE);
  });
});

describe("unit_prices_when: the three options", () => {
  it("priceAskStep × 3 options: nothing missing is the quote in every option", () => {
    for (const when of WHENS) for (const asks of [1, 2, 3]) expect(priceAskStep(asks, [" "], when)).toEqual({ kind: "quote" });
    // up_front: unit prices from the first ask.
    expect(unitPricesFromAsk("up_front")).toBe(1);
    for (const asks of [1, 2, 3]) expect(priceAskStep(asks, MISSING, "up_front")).toEqual({ kind: "unit_prices", missing: MISSING });
    // second_ask (the default): the first asks, the second gives them.
    expect(priceAskStep(1, MISSING, "second_ask")).toEqual({ kind: "ask_missing", missing: MISSING });
    expect(priceAskStep(2, MISSING, "second_ask")).toEqual({ kind: "unit_prices", missing: MISSING });
    // with_quote_only: never, however many times.
    expect(unitPricesFromAsk("with_quote_only")).toBe(Number.POSITIVE_INFINITY);
    for (const asks of [1, 2, 3, 50]) expect(priceAskStep(asks, MISSING, "with_quote_only")).toEqual({ kind: "ask_missing", missing: MISSING });
  });

  it("priceQuestionResult × 3 options: what each ask carries and its next action", () => {
    const u = { items: [{ item: "wireless fridge sensor", per: "device", price: "five hundred and ninety shekels" }], total_built_from: "x", vat: "v" };
    const read = vi.fn(() => u);
    // up_front: the first ask gets the unit prices, with today's second-ask next action.
    expect(priceQuestionResult(1, MISSING, read, "up_front")).toEqual({ facts: { asks: 1, missing: MISSING, unit_prices: u }, next: PRICE_NEXT.unitPrices(MISSING) });
    // with_quote_only: never the unit prices (not even read); from the second ask the callback or carrying on.
    read.mockClear();
    const first = priceQuestionResult(1, MISSING, read, "with_quote_only");
    expect(first).toEqual({ facts: { asks: 1, missing: MISSING }, next: PRICE_NEXT.withQuote(MISSING) });
    expect(first.next).toBe("say the exact price comes with the quote, and ask for Number of sites and how many wireless fridge sensor in your own words, so you can make it");
    for (const asks of [2, 3]) {
      const r = priceQuestionResult(asks, MISSING, read, "with_quote_only");
      expect(r).toEqual({ facts: { asks, missing: MISSING }, next: PRICE_NEXT.withQuote(MISSING, true) });
      expect(r.next).toContain("; if they would rather not say now, offer a call back from the team or carry on with what they want to know");
    }
    expect(read).not.toHaveBeenCalled();
    // Nothing missing: the quote now, every option.
    for (const when of WHENS) expect(priceQuestionResult(3, [], read, when)).toEqual({ facts: { asks: 3 }, next: PRICE_NEXT.quote });
    // The default: today's results.
    expect(priceQuestionResult(1, MISSING, read, "second_ask")).toEqual(priceQuestionResult(1, MISSING, read));
    expect(priceQuestionResult(2, MISSING, read, "second_ask")).toEqual(priceQuestionResult(2, MISSING, read));
  });

  it("the generated rule lines of up_front: unit prices on the first ask, no typical or example total, the VAT clause from the settings", () => {
    const before = priceBeforeQuoteRule(undefined, "up_front");
    expect(before.key).toBe(PRICE_BEFORE_QUOTE.key);
    expect(before.title).toBe(PRICE_BEFORE_QUOTE.title);
    expect(before.text).toBe(
      "When the buyer asks the price and there is no quote yet: if you have what the quote needs, say you will give the exact price in a moment and make the quote right away. If something it needs is missing (a field still missing for a quote, or how many of an item), give the unit prices (each item and any monthly fee; they are before VAT, and VAT is not mentioned unless the buyer asks) and briefly how the total is built, never a typical or example total; then ask for exactly that, in your own words, saying it is so you can give them the exact price. Unit prices only from a tool result, never from memory or these instructions.",
    );
    const again = priceAskedAgainRule(undefined, "up_front");
    expect(again.key).toBe(PRICE_ASKED_AGAIN.key);
    expect(again.text).toBe(
      "Asked again without that information: give the unit prices again if they want them (each item and any monthly fee; they are before VAT, and VAT is not mentioned unless the buyer asks), never a typical or example total, then ask again for what the quote needs; never refuse or stall a buyer who wants to move ahead. Unit prices only from a tool result, never from memory or these instructions.",
    );
    // The VAT settings keep applying to the unit prices' clause.
    const incl = { amounts_said: "including_vat", mention_vat: "always" } as const;
    expect(priceBeforeQuoteRule(incl, "up_front").text).toContain(`(each item and any monthly fee; ${unitPricesVatClause(incl)})`);
    expect(priceAskedAgainRule(incl, "up_front").text).toContain(`(each item and any monthly fee; ${unitPricesVatClause(incl)})`);
  });

  it("the generated rule lines of with_quote_only: the price comes with the quote, never unit prices, a kind ask and the callback or carrying on", () => {
    expect(priceBeforeQuoteRule(undefined, "with_quote_only").text).toBe(
      "When the buyer asks the price and there is no quote yet: if you have what the quote needs, say you will give the exact price in a moment and make the quote right away. If something it needs is missing (a field still missing for a quote, or how many of an item), say the exact price comes with the quote and ask for exactly that, in your own words. No unit prices or totals before the quote.",
    );
    expect(priceAskedAgainRule(undefined, "with_quote_only").text).toBe(
      "Asked again without that information: still no unit prices or totals before the quote. Say kindly that the exact price comes with the quote and ask again for what it needs; if they would rather not say now, offer a call back from the team or carry on with what they want to know. Never refuse or stall a buyer who wants to move ahead.",
    );
    // No VAT clause to vary: no prices are said before the quote.
    expect(priceAskedAgainRule({ amounts_said: "including_vat", mention_vat: "always" }, "with_quote_only")).toEqual(priceAskedAgainRule(undefined, "with_quote_only"));
  });

  it("the setting is read only from `when`: VAT settings alone (chat today) keep today's timing", () => {
    const stored = { ...DEFAULT_SALES_SETTINGS, unit_prices_when: "with_quote_only" } as const;
    expect(priceAskedAgainRule(stored)).toEqual(PRICE_ASKED_AGAIN);
    expect(priceBeforeQuoteRule(stored)).toEqual(PRICE_BEFORE_QUOTE);
  });

  it("a call's generated lines: the prices line and the stage lines by option", () => {
    expect(leanPricesLine({ ...DEFAULT_SALES_SETTINGS, unit_prices_when: "up_front" })).toBe(LEAN_PRICES_LINE);
    expect(leanPricesLine({ ...DEFAULT_SALES_SETTINGS, unit_prices_when: "with_quote_only" })).toBe(
      LEAN_PRICES_LINE.replace("(create_quote, check_offer, or the unit prices update_deal_state gives)", "(create_quote or check_offer)"),
    );
    const stage = "Prices: only from create_quote. State no price and no total before the quote is made.\nDo: give no number yet: ask what is missing.";
    expect(leanStage(stage)).toBe(
      "Prices: totals only from create_quote; before it, only the unit prices update_deal_state gives after a second price question.\nDo: as \"Price before the quote\" says: ask only what the quote still needs, or call create_quote.",
    );
    expect(leanStage(stage, "up_front")).toBe(
      "Prices: totals only from create_quote; before it, only the unit prices update_deal_state gives for a price question.\nDo: as \"Price before the quote\" says: the unit prices update_deal_state gives, then ask only what the quote still needs; or call create_quote.",
    );
    expect(leanStage(stage, "with_quote_only")).toBe(
      "Prices: only from create_quote. State no price and no total before the quote is made.\nDo: as \"Price before the quote\" says: ask only what the quote still needs, or call create_quote.",
    );
    // The "price asked" swap of the stable prompt: the prices line and both rules generated from the setting.
    const swap = (when: (typeof WHENS)[number]) => leanV2Swaps({ ...DEFAULT_SALES_SETTINGS, unit_prices_when: when }).find((w) => w.label === "price asked")!.to;
    expect(swap("up_front")).toBe([LEAN_PRICES_LINE, ruleLine(priceBeforeQuoteRule(undefined, "up_front")), ruleLine(priceAskedAgainRule(undefined, "up_front"))].join("\n"));
    expect(swap("with_quote_only")).toContain(ruleLine(priceAskedAgainRule(undefined, "with_quote_only")));
  });
});
