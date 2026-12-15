/**
 * The "Facts of this conversation" block as the V2 chat reads it (owner, 14 Dec 2026; P3 of the paid check):
 * renderConversationFactsChat (lib/agent/conversation-facts.ts). Every quote amount is in the basis the agent says
 * (`amounts_said`), labelled, with the other basis on one labelled line; the conversion is the chat tool results' one
 * (lib/sales-core beforeVat / includingVat; totals as price_logic has them). The rate comes from the quote's list. The
 * default rendering (calls: lib/voice-guarded/history.ts) stays as it was. Pure.
 */
import { describe, expect, it } from "vitest";
import { chatQuoteAmounts, renderConversationFacts, renderConversationFactsChat, type ConversationFacts, type FactQuote, type FactQuoteLine } from "@/lib/agent/conversation-facts";
import { quotePriceLogic } from "@/lib/agent/v2/price-logic";

const line = (qty: number, code: string, name: string, charge: FactQuoteLine["charge"], minor: number): FactQuoteLine => ({
  code, name, qty, charge, minor, period: charge === "one-time" ? null : charge === "yearly" ? "year" : "month",
  price: `₪${(minor / 100).toLocaleString("en-US", { minimumFractionDigits: 2 })}${charge === "monthly" ? "/month" : ""}`,
});
/** The paid check's quote T-1 v1 on the seed's list, which includes VAT 18% (tests/helpers/pricing.ts). */
const INCL: FactQuote = {
  number: "T-1", version: 1, status: "sent", held: false, currency: "ILS",
  lines: [line(1, "SNS-200", "fridge sensor", "one-time", 59_000), line(1, "GW-10", "gateway", "one-time", 66_000), line(1, "PLAN-M", "monitoring plan", "monthly", 9_000), line(1, "SVC-INST", "Installation", "one-time", 0)],
  totals: { todayIncludingVat: "₪1,250.00", recurringIncludingVat: "₪90.00/month", discountPercent: 0 },
  validUntil: "2026-12-21",
  vat: { pricesIncludeTax: true, taxRateBp: 1800, period: "month", oneTimeTotalMinor: 125_000, oneTimeTaxMinor: 19_068, recurringTotalMinor: 9_000, recurringTaxMinor: 1_373 },
};
/** The same quote on a list before VAT (lines stored before VAT, totals including VAT), at another rate (17%). */
const EXCL: FactQuote = {
  ...INCL,
  lines: [line(1, "SNS-200", "fridge sensor", "one-time", 50_000), line(1, "GW-10", "gateway", "one-time", 55_932), line(1, "PLAN-M", "monitoring plan", "monthly", 7_627), line(1, "SVC-INST", "Installation", "one-time", 0)],
  totals: { todayIncludingVat: "₪1,239.40", recurringIncludingVat: "₪89.24/month", discountPercent: 0 },
  vat: { pricesIncludeTax: false, taxRateBp: 1700, period: "month", oneTimeTotalMinor: 123_940, oneTimeTaxMinor: 18_008, recurringTotalMinor: 8_924, recurringTaxMinor: 1_297 },
};
const NO_VAT: FactQuote = { ...EXCL, totals: { todayIncludingVat: "₪1,059.32", recurringIncludingVat: "₪76.27/month", discountPercent: 0 }, vat: { ...EXCL.vat, taxRateBp: 0, oneTimeTotalMinor: 105_932, oneTimeTaxMinor: 0, recurringTotalMinor: 7_627, recurringTaxMinor: 0 } };
const facts = (...quotes: FactQuote[]): ConversationFacts => ({ quotes, offers: [], orderForm: null });
const block = (q: FactQuote, s?: Parameters<typeof renderConversationFactsChat>[1]) => renderConversationFactsChat(facts(q), s).split("\n").slice(3);

describe("renderConversationFactsChat: a list that includes VAT (the paid check's T-1)", () => {
  it("defaults (before VAT, VAT only if asked): exactly the owner-approved block", () => {
    expect(block(INCL)).toEqual([
      "  Lines (before VAT): 1 × SNS-200 (fridge sensor), one-time: ₪500.00; 1 × GW-10 (gateway), one-time: ₪559.32; 1 × PLAN-M (monitoring plan), monthly: ₪76.27/month; 1 × SVC-INST (Installation), one-time: ₪0.00.",
      "  Totals (before VAT): today ₪1,059.32; recurring ₪76.27/month.",
      "  Including VAT 18% (only if the buyer asks about VAT): today ₪1,250.00; recurring ₪90.00/month.",
    ]);
  });
  it("amounts_said including_vat: the stored amounts labelled including VAT, the before-VAT totals on the other line", () => {
    expect(block(INCL, { amounts_said: "including_vat", mention_vat: "only_if_asked" })).toEqual([
      "  Lines (including VAT): 1 × SNS-200 (fridge sensor), one-time: ₪590.00; 1 × GW-10 (gateway), one-time: ₪660.00; 1 × PLAN-M (monitoring plan), monthly: ₪90.00/month; 1 × SVC-INST (Installation), one-time: ₪0.00.",
      "  Totals (including VAT): today ₪1,250.00; recurring ₪90.00/month.",
      "  Before VAT 18% (only if the buyer asks about VAT): today ₪1,059.32; recurring ₪76.27/month.",
    ]);
  });
  it("mention_vat always: the bracket is left out, nothing else changes", () => {
    expect(block(INCL, { amounts_said: "before_vat", mention_vat: "always" })[2]).toBe("  Including VAT 18%: today ₪1,250.00; recurring ₪90.00/month.");
    expect(block(INCL, { amounts_said: "including_vat", mention_vat: "always" })[2]).toBe("  Before VAT 18%: today ₪1,059.32; recurring ₪76.27/month.");
  });
  it("the before-VAT figures equal price_logic's (same conversion and rounding)", () => {
    const logic = quotePriceLogic({
      lines: INCL.lines.map((l) => ({ sku: l.code, name: l.name, qty: l.qty, recurring: l.charge !== "one-time", unitMinor: l.minor, totalMinor: l.minor, ...(l.code === "SVC-INST" ? { service: true } : {}) })),
      currency: "ILS", pricesIncludeTax: true, taxRateBp: 1800, discountBp: 0, period: "month",
      oneTimeTotalMinor: INCL.vat.oneTimeTotalMinor, oneTimeTaxMinor: INCL.vat.oneTimeTaxMinor, recurringTotalMinor: INCL.vat.recurringTotalMinor, recurringTaxMinor: INCL.vat.recurringTaxMinor,
    });
    const a = chatQuoteAmounts(INCL);
    expect(logic.totals).toContain(`the one-time total: ${a.today}`);
    expect(logic.totals).toContain(`the monthly total: ${a.recurring!.replace("/month", "")} a month`);
    expect(logic.unit_prices).toContain(`each fridge sensor: ${a.lines[0]}`);
    expect(logic.unit_prices).toContain(`each gateway: ${a.lines[1]}`);
    // The line prices: the facts block's, same conversion (the free installation is "included").
    expect(logic.lines).toEqual([`1 × fridge sensor: ${a.lines[0]}`, `1 × gateway: ${a.lines[1]}`, `1 × monitoring plan: ${a.lines[2]!.replace("/month", "")} a month`, "Installation: included"]);
  });
});

describe("renderConversationFactsChat: a list before VAT (no double conversion), the rate from the list", () => {
  it("defaults: the stored line amounts as the before-VAT ones; totals less their VAT; including VAT 17%", () => {
    expect(block(EXCL)).toEqual([
      "  Lines (before VAT): 1 × SNS-200 (fridge sensor), one-time: ₪500.00; 1 × GW-10 (gateway), one-time: ₪559.32; 1 × PLAN-M (monitoring plan), monthly: ₪76.27/month; 1 × SVC-INST (Installation), one-time: ₪0.00.",
      "  Totals (before VAT): today ₪1,059.32; recurring ₪76.27/month.",
      "  Including VAT 17% (only if the buyer asks about VAT): today ₪1,239.40; recurring ₪89.24/month.",
    ]);
  });
  it("amounts_said including_vat: each line with the VAT added once; mention_vat always: no bracket", () => {
    expect(block(EXCL, { amounts_said: "including_vat", mention_vat: "always" })).toEqual([
      "  Lines (including VAT): 1 × SNS-200 (fridge sensor), one-time: ₪585.00; 1 × GW-10 (gateway), one-time: ₪654.40; 1 × PLAN-M (monitoring plan), monthly: ₪89.24/month; 1 × SVC-INST (Installation), one-time: ₪0.00.",
      "  Totals (including VAT): today ₪1,239.40; recurring ₪89.24/month.",
      "  Before VAT 17%: today ₪1,059.32; recurring ₪76.27/month.",
    ]);
  });
});

describe("renderConversationFactsChat: other cases", () => {
  it("no VAT: the amounts as stored, no VAT label and no other line (both settings)", () => {
    for (const s of [undefined, { amounts_said: "including_vat" as const, mention_vat: "always" as const }]) {
      expect(block(NO_VAT, s)).toEqual([
        "  Lines: 1 × SNS-200 (fridge sensor), one-time: ₪500.00; 1 × GW-10 (gateway), one-time: ₪559.32; 1 × PLAN-M (monitoring plan), monthly: ₪76.27/month; 1 × SVC-INST (Installation), one-time: ₪0.00.",
        "  Totals: today ₪1,059.32; recurring ₪76.27/month.",
      ]);
    }
  });
  it("a held quote: no amounts, as the default rendering; a discount and a line still to be priced", () => {
    const held = { ...INCL, held: true, status: "awaiting_approval" as const };
    expect(renderConversationFactsChat(facts(held))).toBe(renderConversationFacts(facts(held)));
    const open = { ...INCL, totals: { ...INCL.totals, todayIncludingVat: null, discountPercent: 5 }, lines: [...INCL.lines.slice(0, 3), { ...INCL.lines[3], minor: null, price: null }] };
    expect(block(open)).toEqual([
      "  Lines (before VAT): 1 × SNS-200 (fridge sensor), one-time: ₪500.00; 1 × GW-10 (gateway), one-time: ₪559.32; 1 × PLAN-M (monitoring plan), monthly: ₪76.27/month; 1 × SVC-INST (Installation), one-time: priced by the seller.",
      "  Totals (before VAT): today to be priced by the seller; recurring ₪76.27/month; discount 5% off the one-time charges.",
      "  Including VAT 18% (only if the buyer asks about VAT): today to be priced by the seller; recurring ₪90.00/month.",
    ]);
  });
  it("the default rendering (calls) is today's, byte for byte", () => {
    expect(renderConversationFacts(facts(INCL))).toBe([
      "## Facts of this conversation",
      "Quotes (newest first):",
      "- T-1 v1. Status: sent to the buyer. Valid until: 2026-12-21.",
      "  Lines: 1 × SNS-200 (fridge sensor), one-time: ₪590.00; 1 × GW-10 (gateway), one-time: ₪660.00; 1 × PLAN-M (monitoring plan), monthly: ₪90.00/month; 1 × SVC-INST (Installation), one-time: ₪0.00.",
      "  Totals: today ₪1,250.00 including VAT; recurring ₪90.00/month including VAT.",
    ].join("\n"));
  });
});
