/**
 * V2 chat (lib/agent/v2/switch.ts): no amount including VAT is ever a figure the model reads to say (owner, 4 Dec
 * 2026: amounts are said before VAT; VAT only if the buyer asks). On a price list that includes VAT, three results
 * carry list amounts (which include VAT): search_catalog's item prices, check_fit's line amounts and check_offer's
 * terms text (a volume offer's unit prices).
 * - beforeVatFigures (live, V2 turns only): the before-VAT amounts of those, worked out from the price list (catalog)
 *   or from the amounts themselves (lines, terms; each read back exactly, else left out), stored with the result
 *   under BEFORE_VAT_KEY, so the figure check accepts them and the history replays them. The stored amounts that
 *   include VAT stay as they are: a buyer who asks gets them past the figure check too.
 * - The V2 view (lib/agent/v2/tools.ts) puts the before-VAT amounts in their place and the amounts including VAT
 *   under the `vat` fact only (only if the buyer asks); with no before-VAT amounts (an older row), the amounts
 *   including VAT go under `vat` and nothing takes their place.
 * Pure.
 */
import type { PriceList, PriceListEntry } from "@/db/schema";
import { formatMoney } from "@/lib/domain/money";

/** Where a V2 turn stores the before-VAT amounts with the result. */
export const BEFORE_VAT_KEY = "before_vat_figures";

type List = Pick<PriceList, "currency" | "pricesIncludeTax" | "taxRateBp">;

/**
 * An amount of a list as before VAT: a list that includes VAT has the VAT taken out, rounded to the minor unit as
 * the quote does (lib/catalog/pricing.ts computeTotals). TODO(sales-core): Voice is moving beforeVat into
 * lib/sales-core; this goes then.
 */
export const beforeVatMinor = (minor: number, l: Pick<PriceList, "pricesIncludeTax" | "taxRateBp">): number =>
  (l.pricesIncludeTax && l.taxRateBp > 0 ? Math.round((minor * 10_000) / (10_000 + l.taxRateBp)) : minor);

const PERIOD = /\/(month|year)$/;

/** The minor units of an amount formatMoney wrote in this currency ("₪1,770.00/month"), or null when it does not read back exactly. */
export function minorOf(text: string, currency: string): { minor: number; period?: "month" | "year" } | null {
  const period = PERIOD.exec(text)?.[1] as "month" | "year" | undefined;
  const bare = text.replace(PERIOD, "");
  const n = /\d[\d,]*(?:\.\d+)?/.exec(bare);
  if (!n) return null;
  const digits = new Intl.NumberFormat("en-US", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;
  const minor = Math.round(Number(n[0].replace(/,/g, "")) * 10 ** digits);
  if (!Number.isFinite(minor) || formatMoney(minor, currency) !== bare) return null;
  return { minor, ...(period ? { period } : {}) };
}

/** One amount as before VAT, in the same format; null when it does not read back. */
export function amountBeforeVat(text: string, l: List): string | null {
  const m = minorOf(text, l.currency);
  return m ? formatMoney(beforeVatMinor(m.minor, l), l.currency, m.period ? { period: m.period } : {}) : null;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The money amounts in a text (formatMoney's form in this currency). */
export function moneyIn(text: string, currency: string): string[] {
  const symbol = formatMoney(0, currency).replace(/[\d.,\s]/g, "");
  if (!symbol) return [];
  return text.match(new RegExp(`${escape(symbol)}\\d[\\d,]*(?:\\.\\d+)?(?:/(?:month|year))?`, "g")) ?? [];
}

/** A text with every amount as before VAT; null when an amount does not read back. */
export function textBeforeVat(text: string, l: List): string | null {
  let out = text;
  for (const a of new Set(moneyIn(text, l.currency))) {
    const b = amountBeforeVat(a, l);
    if (b === null) return null;
    out = out.split(a).join(b);
  }
  return out;
}

export type CatalogBeforeVat = { one_time_price?: string | null; recurring_price?: string | null; volume_prices?: string[] };
export type BeforeVatFigures = {
  items?: Record<string, CatalogBeforeVat>;
  /** check_fit's line amounts, by line index (null: not read back). */
  lines?: (string | null)[];
  /** check_offer's offer terms. */
  terms?: string;
};

/**
 * The before-VAT amounts of a result on a list that includes VAT (live, V2 turns); null when there is nothing to
 * add (a list before VAT or with no VAT, a refusal, prices withheld). `entries`: the list's entries (search_catalog).
 */
export function beforeVatFigures(name: string, result: Record<string, unknown>, l: List, entries: readonly PriceListEntry[] = []): BeforeVatFigures | null {
  if (!l.pricesIncludeTax || l.taxRateBp <= 0) return null;
  const money = (minor: number, period?: "month" | "year") => formatMoney(beforeVatMinor(minor, l), l.currency, period ? { period } : {});
  if (name === "search_catalog" && Array.isArray(result.items)) {
    const bySku = new Map(entries.map((e) => [e.sku, e]));
    const items: Record<string, CatalogBeforeVat> = {};
    for (const i of result.items as Record<string, unknown>[]) {
      const e = typeof i.sku === "string" ? bySku.get(i.sku) : undefined;
      if (!e || !("one_time_price" in i)) continue;
      const period = e.recurringPeriod ?? "month";
      const part = (charged: boolean, minor: number | null, p?: "month" | "year") => (!charged ? null : minor === null ? "priced by the seller on request" : money(minor, p));
      items[i.sku as string] = {
        one_time_price: part(e.oneTimeCharged, e.oneTimeMinor),
        recurring_price: part(e.recurringCharged, e.recurringMinor, period),
        volume_prices: [
          ...(e.oneTimeCharged ? e.oneTimeTiers.map((t) => `one-time from ${t.minQty}: ${money(t.priceMinor)}`) : []),
          ...(e.recurringCharged ? e.recurringTiers.map((t) => `recurring from ${t.minQty}: ${money(t.priceMinor, period)}`) : []),
        ],
      };
    }
    return Object.keys(items).length ? { items } : null;
  }
  if ((name === "check_fit" || name === "create_quote") && Array.isArray(result.lines)) {
    const lines = (result.lines as Record<string, unknown>[]).map((x) => (typeof x.total_including_vat === "string" ? amountBeforeVat(x.total_including_vat, l) : null));
    return lines.some((x) => x !== null) ? { lines } : null;
  }
  if (name === "check_offer" && result.offer && typeof result.offer === "object") {
    const terms = (result.offer as { terms?: unknown }).terms;
    if (typeof terms !== "string" || !moneyIn(terms, l.currency).length) return null;
    const b = textBeforeVat(terms, l);
    return b === null ? null : { terms: b };
  }
  return null;
}
