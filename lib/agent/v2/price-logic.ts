/**
 * V2 chat (lib/agent/v2/switch.ts): a ready quote's price logic, as the lean voice call gives it (owner, 4 Dec 2026,
 * relayed by Voice; lib/voice-guarded/quote-spoken.ts shortQuoteSpoken): each main product's unit price, then the
 * quantities, then each total (one-time, monthly), every amount BEFORE VAT and no VAT word. An approach, not a template:
 * short labelled parts (data) the model says in its own words; chat writes amounts as figures. The VAT stays a fact
 * apart (the result's `vat`, lib/agent/v2/tools.ts totalsBeforeVat), for a buyer who asks.
 *
 * Pure. TODO(sales-core): Voice is moving the shared builder (main products, before-VAT amounts) into lib/sales-core;
 * once it lands this imports it and the local mainProducts / beforeVat go.
 */
import { formatMoney } from "@/lib/domain/money";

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
};

/** The order the parts are said in (the same words as Voice's SHORT_ORDER_LABEL items_then_totals). */
export const PRICE_LOGIC_ORDER = "each main product's unit price, then the quantities, then each total";

export type QuotePriceLogic = {
  order: string;
  amounts: "before VAT, said with no VAT words";
  unit_prices: string[];
  quantities: string;
  totals: string[];
};

/** An amount of the quote before VAT (lines that include VAT: the VAT taken out, rounded to the minor unit). */
const beforeVat = (minor: number, q: Pick<QuoteLogicInput, "pricesIncludeTax" | "taxRateBp">) =>
  (q.pricesIncludeTax && q.taxRateBp > 0 ? Math.round((minor * 10_000) / (10_000 + q.taxRateBp)) : minor);

type Item = { name: string; qty: number; service: boolean; oneUnit: number | null; recUnit: number | null };

/** The quote's items, one per SKU (a one-time and a recurring line of one SKU together); one unit price per charge. */
function itemsOf(lines: readonly QuoteLogicLine[]): Item[] {
  const by = new Map<string, { name: string; oneQty: number; recQty: number; one: Set<number | null>; rec: Set<number | null>; service: boolean }>();
  for (const l of lines) {
    const it = by.get(l.sku) ?? { name: l.plainName?.trim() || l.name, oneQty: 0, recQty: 0, one: new Set(), rec: new Set(), service: false };
    if (l.service) it.service = true;
    if (l.recurring) { it.recQty += l.qty; it.rec.add(l.unitMinor); } else { it.oneQty += l.qty; it.one.add(l.unitMinor); }
    by.set(l.sku, it);
  }
  const unit = (s: Set<number | null>) => (s.size === 1 ? [...s][0] : null);
  return [...by.values()].map((it) => ({ name: it.name, qty: it.oneQty || it.recQty, service: it.service, oneUnit: unit(it.one), recUnit: unit(it.rec) }));
}

/** The main priced products (Voice's mainProducts): not a service, a unit price above zero; only services: those. */
function mainProducts(all: readonly Item[]): Item[] {
  const priced = all.filter((i) => (i.oneUnit ?? 0) > 0 || (i.recUnit ?? 0) > 0);
  const products = priced.filter((i) => !i.service);
  return products.length ? products : priced;
}

const andList = (xs: readonly string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);

/** A ready quote's price logic for chat (pure): figures before VAT, no VAT words. */
export function quotePriceLogic(q: QuoteLogicInput): QuotePriceLogic {
  const money = (m: number, period?: "month" | "year") => formatMoney(m, q.currency, period ? { period } : {});
  const net = (m: number) => beforeVat(m, q);
  const unit_prices = mainProducts(itemsOf(q.lines)).map((i) => {
    const parts = [
      i.oneUnit !== null && i.oneUnit > 0 ? money(net(i.oneUnit)) : "",
      i.recUnit !== null && i.recUnit > 0 ? money(net(i.recUnit), q.period) : "",
    ].filter(Boolean);
    return `each ${i.name}: ${parts.join(", plus ")}`;
  });
  const quantities = andList(itemsOf(q.lines).map((i) => (i.service && i.qty === 1 ? i.name : `${i.qty} × ${i.name}`)));
  const recurring = q.recurringTotalMinor > 0;
  const discount = q.discountBp > 0 ? " (the discount already taken off)" : "";
  const totals = [
    ...(q.oneTimeTotalMinor > 0 || !recurring ? [`${recurring ? "one-time total" : "total"}: ${money(q.oneTimeTotalMinor - q.oneTimeTaxMinor)}${discount}`] : []),
    ...(recurring ? [`${q.period === "year" ? "yearly" : "monthly"} total: ${money(q.recurringTotalMinor - q.recurringTaxMinor, q.period)}`] : []),
  ];
  return { order: PRICE_LOGIC_ORDER, amounts: "before VAT, said with no VAT words", unit_prices, quantities, totals };
}
