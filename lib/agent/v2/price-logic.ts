/**
 * V2 chat (lib/agent/v2/switch.ts): a ready quote's price logic, as the lean voice call gives it (owner, 4 Dec 2026):
 * the shared builder (lib/sales-core quoteWords) with chat's figures ("₪590.00", "3 × <item>"): each main
 * product's unit price, then the quantities, then each total (one-time, monthly), in the seller's order, every amount
 * BEFORE VAT and no VAT word. An approach, not a template: short labelled parts (data) the model says in its own
 * words. The VAT stays a fact apart (the result's `vat`, lib/agent/v2/tools.ts totalsBeforeVat), for a buyer who asks.
 * Pure.
 */
import { formatMoney } from "@/lib/domain/money";
import type { QuoteOrder } from "@/lib/agent/quote-presentation";
import { quoteWords } from "@/lib/sales-core";

/** One stored quote line (quote_lines): its charge, unit price and line total (null: not priced). */
export type QuoteLogicLine = {
  sku: string; name: string; plainName?: string | null; qty: number; recurring: boolean;
  unitMinor: number | null; totalMinor: number | null;
  /** A service (catalog kind): not a main product (its unit price is not named); in the quantities by its name. */
  service?: boolean;
};

export type QuoteLogicInput = {
  lines: readonly QuoteLogicLine[];
  currency: string;
  pricesIncludeTax: boolean;
  taxRateBp: number;
  discountBp: number;
  period: "month" | "year";
  oneTimeTotalMinor: number; oneTimeTaxMinor: number;
  recurringTotalMinor: number; recurringTaxMinor: number;
  /** The seller's order ("how we present a quote"); absent: items then totals. */
  order?: QuoteOrder;
};

export type QuotePriceLogic = {
  /** The order of `parts` (lib/sales-core QUOTE_WORDS_ORDER_LABEL). */
  order: string;
  amounts: "before VAT, said with no VAT words";
  parts: string[];
};

/** A ready quote's price logic for chat (pure): figures before VAT, no VAT words. */
export function quotePriceLogic(q: QuoteLogicInput): QuotePriceLogic {
  const w = quoteWords({
    lines: q.lines.map((l) => ({
      sku: l.sku, name: l.plainName?.trim() || l.name, qty: l.qty, charge: l.recurring ? "recurring" : "one_time",
      unitMinor: l.unitMinor, totalMinor: l.totalMinor, ...(l.service ? { service: true } : {}),
    })),
    pricesIncludeTax: q.pricesIncludeTax, taxRateBp: q.taxRateBp, discountBp: q.discountBp,
    oneTimeTotalMinor: q.oneTimeTotalMinor, recurringTotalMinor: q.recurringTotalMinor,
    oneTimeTaxMinor: q.oneTimeTaxMinor, recurringTaxMinor: q.recurringTaxMinor,
    period: q.period, language: "en", ...(q.order ? { order: q.order } : {}),
    money: (m) => formatMoney(m, q.currency),
    count: (qty, name) => `${qty} × ${name}`,
  });
  return { order: w.orderLabel, amounts: "before VAT, said with no VAT words", parts: w.parts };
}
