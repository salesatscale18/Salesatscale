/**
 * V2 chat (lib/agent/v2/switch.ts): a ready quote's price logic, as the lean voice call gives it (owner, 4 Dec 2026):
 * the shared builder (lib/sales-core quoteWords) with chat's figures ("₪590.00", "3 × <item>"): each main
 * product's unit price, then the quantities, then each total (one-time, monthly), in the seller's order, every amount
 * BEFORE VAT and no VAT word. An approach, not a template: short labelled parts (data) the model says in its own
 * words. The VAT stays a fact apart (the result's `vat`, lib/agent/v2/tools.ts totalsBeforeVat), for a buyer who asks.
 * Those are the defaults of the VAT sales settings (`sales`, passed to quoteWords): including VAT, and/or the basis
 * said once as the last part.
 * Pure.
 */
import { formatMoney } from "@/lib/domain/money";
import type { QuoteOrder } from "@/lib/agent/quote-presentation";
import { amountsIncludeVat, quoteWords, vatAlwaysMentioned, type VatSettings } from "@/lib/sales-core";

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
  /** The VAT settings (amounts_said, mention_vat; lib/sales-core/settings.ts). Absent: the defaults. */
  sales?: VatSettings;
};

export type QuotePriceLogic = {
  /** The order of `parts` (lib/sales-core QUOTE_WORDS_ORDER_LABEL). */
  order: string;
  /** How the amounts are said (quotePriceLogicAmounts). */
  amounts: string;
  parts: string[];
};

/**
 * How a quote's amounts are said, by the VAT settings (the defaults: "before VAT, said with no VAT words"). A quote
 * with no VAT says its amounts as they are; the label then stays the default one.
 */
export function quotePriceLogicAmounts(s?: VatSettings): string {
  const basis = amountsIncludeVat(s) ? "including VAT" : "before VAT";
  return vatAlwaysMentioned(s) ? `${basis}, the basis said once (the last part)` : `${basis}, said with no VAT words`;
}

/** A ready quote's price logic for chat (pure): figures before VAT, no VAT words (the defaults; else by `sales`). */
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
    ...(q.sales ? { sales: q.sales } : {}),
  });
  return { order: w.orderLabel, amounts: quotePriceLogicAmounts(q.taxRateBp > 0 ? q.sales : undefined), parts: w.parts };
}
