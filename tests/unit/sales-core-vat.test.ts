/**
 * lib/sales-core/vat-words.ts: the VAT wording generated from the settings amounts_said and mention_vat. With the
 * defaults (or no settings) every generated text is today's, byte for byte.
 */
import { describe, expect, it } from "vitest";
import { DEFAULT_SALES_SETTINGS, PRICE_ASKED_AGAIN, priceAskedAgainRule, unitPricesVatClause, vatLine } from "@/lib/sales-core";
import { LEAN_PRICES_LINE, leanPricesLine } from "@/lib/voice-guarded/lean";

const TODAY_VAT_LINE = "Amounts are before VAT; mention VAT only if the buyer asks (from the result's facts).";
const TODAY_RULE = "Asked again without that information: you may give the unit prices (each item and any monthly fee; they are before VAT, and VAT is not mentioned unless the buyer asks) and briefly how the total is built; never refuse or stall a buyer who wants to move ahead. Unit prices only from a tool result, never from memory or these instructions.";
const TODAY_PRICES_LINE = "- Prices: say a price, total or discount only from a tool result (create_quote, check_offer, or the unit prices update_deal_state gives), never from memory. A price question: record price_asked with update_deal_state first; its result says what is open. Amounts are before VAT; mention VAT only if the buyer asks (from the result's facts).";

describe("VAT wording: the defaults are today's text", () => {
  it("vatLine, the rule clause, price_asked_again and the call's prices line", () => {
    for (const s of [undefined, DEFAULT_SALES_SETTINGS, { amounts_said: "before_vat", mention_vat: "only_if_asked" } as const]) {
      expect(vatLine(s)).toBe(TODAY_VAT_LINE);
      expect(unitPricesVatClause(s)).toBe("they are before VAT, and VAT is not mentioned unless the buyer asks");
      expect(priceAskedAgainRule(s)).toEqual(PRICE_ASKED_AGAIN);
      expect(leanPricesLine(s)).toBe(TODAY_PRICES_LINE);
    }
    expect(PRICE_ASKED_AGAIN.text).toBe(TODAY_RULE);
    expect(LEAN_PRICES_LINE).toBe(TODAY_PRICES_LINE);
  });
});
