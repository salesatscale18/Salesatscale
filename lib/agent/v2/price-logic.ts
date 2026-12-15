/**
 * V2 chat (lib/agent/v2/switch.ts): a ready quote's price logic, as labelled figures with no order between them (owner,
 * 15 Dec 2026, "How the agent presents the price", design 2A): the quote's lines (each with its line price), the main
 * products' unit prices and the totals (one-time, monthly), every amount BEFORE VAT and no VAT word (the defaults of
 * the VAT sales settings `sales`: including VAT, and/or the basis said once as the totals' last part). The unit prices
 * and the totals come from the shared builder (lib/sales-core quoteWords, unchanged, in its default order); the lines
 * from the same stored lines. How the price is presented (the order and what is said) is the company's text, or the
 * platform default, given next to it in the view only (lib/agent/v2/tools.ts presentPrice): never stored, never a
 * source of allowed figures. Calls never read this (they build their spoken quote in lib/voice-guarded/quote-spoken.ts).
 * The VAT stays a fact apart (the result's `vat`, lib/agent/v2/tools.ts totalsBeforeVat), for a buyer who asks.
 * Pure.
 */
import { formatMoney } from "@/lib/domain/money";
import { amountSaid, amountsIncludeVat, isFreeItem, quoteItems, quoteWords, vatAlwaysMentioned, type QuoteWordsLine, type VatSettings } from "@/lib/sales-core";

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
  /** The VAT settings (amounts_said, mention_vat; lib/sales-core/settings.ts). Absent: the defaults. */
  sales?: VatSettings;
};

export type QuotePriceLogic = {
  /** How the amounts are said (quotePriceLogicAmounts). */
  amounts: string;
  /** Each item of the quote with its price for the quantity ("3 × <item>: <amount>"; "<item>: included" at no charge). */
  lines: string[];
  /** The main products' unit prices ("each <item>: <amount>"). */
  unit_prices: string[];
  /** The totals ("the one-time total: …", "the monthly total: … a month"; with a discount, worded on the first). */
  totals: string[];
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
  const lines: QuoteWordsLine[] = q.lines.map((l) => ({
    sku: l.sku, name: l.plainName?.trim() || l.name, qty: l.qty, charge: l.recurring ? "recurring" : "one_time",
    unitMinor: l.unitMinor, totalMinor: l.totalMinor, ...(l.service ? { service: true } : {}),
  }));
  const money = (m: number) => formatMoney(m, q.currency);
  const sales = q.taxRateBp > 0 ? q.sales : undefined;
  const w = quoteWords({
    lines,
    pricesIncludeTax: q.pricesIncludeTax, taxRateBp: q.taxRateBp, discountBp: q.discountBp,
    oneTimeTotalMinor: q.oneTimeTotalMinor, recurringTotalMinor: q.recurringTotalMinor,
    oneTimeTaxMinor: q.oneTimeTaxMinor, recurringTaxMinor: q.recurringTaxMinor,
    period: q.period, language: "en",
    money,
    count: (qty, name) => `${qty} × ${name}`,
    ...(q.sales ? { sales: q.sales } : {}),
  });
  // quoteWords' default order (items then totals): the unit prices ("each …"), the quantities ("for …"), the totals
  // (and, with mention_vat always, the basis last). The quantities are in `lines` here.
  const set = w.parts.findIndex((p) => !p.startsWith("each "));
  const unitPrices = set < 0 ? w.parts : w.parts.slice(0, set);
  const totals = set < 0 ? [] : w.parts.slice(set + 1);
  // Each item (the lines of one SKU together, as quoteWords counts them) with its price for the quantity, on the
  // basis said (amounts_said), as quoteWords converts a unit price.
  const list = { pricesIncludeTax: q.pricesIncludeTax, taxRateBp: q.taxRateBp };
  const perWord = q.period === "year" ? "a year" : "a month";
  const said = (m: number) => money(amountSaid(m, list, sales));
  const items = quoteItems(lines).map((i) => {
    const name = i.service && i.qty === 1 ? i.name : `${i.qty} × ${i.name}`;
    if (isFreeItem(i)) return `${name}: included`;
    const price = [
      i.oneTotal !== null && i.oneTotal > 0 ? said(i.oneTotal) : "",
      i.recTotal !== null && i.recTotal > 0 ? `${said(i.recTotal)} ${perWord}` : "",
    ].filter(Boolean).join(", plus ");
    return `${name}: ${price || "priced by the seller"}`;
  });
  return { amounts: quotePriceLogicAmounts(sales), lines: items, unit_prices: unitPrices, totals };
}
