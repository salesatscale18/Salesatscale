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
import { beforeVat, includingVat } from "@/lib/sales-core";

/** Where a V2 turn stores the before-VAT amounts with the result. */
export const BEFORE_VAT_KEY = "before_vat_figures";

/**
 * Where a V2 turn stores the amounts including VAT with the result (sales setting `amounts_said: including_vat`, Dec
 * 2026), on a price list that excludes VAT: the same three results as BEFORE_VAT_KEY, worked out the same way
 * (includingVatFigures; lib/sales-core includingVat, never added twice). The figure check accepts them and the replay
 * shows them; the stored amounts before VAT stay as they are and go under the `vat` fact in the V2 view.
 */
export const INCLUDING_VAT_KEY = "including_vat_figures";

/**
 * Where a V2 turn stores which volume prices search_catalog's view shows (the `volume_prices` setting, lib/agent/v2/
 * price-ask.ts volumeTierFilter): per SKU, the indexes of `volume_prices` kept. Absent (or a SKU not in it): every
 * volume price shown, as an older row did. Stored only when the filter leaves one out.
 */
export const VOLUME_SHOWN_KEY = "volume_prices_shown";

type List = Pick<PriceList, "currency" | "pricesIncludeTax" | "taxRateBp">;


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

type Convert = (minor: number, l: List) => number;

/** One amount converted (before or including VAT), in the same format; null when it does not read back. */
function amountAs(text: string, l: List, to: Convert): string | null {
  const m = minorOf(text, l.currency);
  return m ? formatMoney(to(m.minor, l), l.currency, m.period ? { period: m.period } : {}) : null;
}

/** One amount as before VAT, in the same format; null when it does not read back. */
export const amountBeforeVat = (text: string, l: List): string | null => amountAs(text, l, beforeVat);
/** One amount as including VAT (a list that excludes VAT: the VAT added), in the same format; null when it does not read back. */
export const amountIncludingVat = (text: string, l: List): string | null => amountAs(text, l, includingVat);

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The money amounts in a text (formatMoney's form in this currency). */
export function moneyIn(text: string, currency: string): string[] {
  const symbol = formatMoney(0, currency).replace(/[\d.,\s]/g, "");
  if (!symbol) return [];
  return text.match(new RegExp(`${escape(symbol)}\\d[\\d,]*(?:\\.\\d+)?(?:/(?:month|year))?`, "g")) ?? [];
}

function textAs(text: string, l: List, to: Convert): string | null {
  let out = text;
  for (const a of new Set(moneyIn(text, l.currency))) {
    const b = amountAs(a, l, to);
    if (b === null) return null;
    out = out.split(a).join(b);
  }
  return out;
}

/** A text with every amount as before VAT; null when an amount does not read back. */
export const textBeforeVat = (text: string, l: List): string | null => textAs(text, l, beforeVat);
/** A text with every amount as including VAT; null when an amount does not read back. */
export const textIncludingVat = (text: string, l: List): string | null => textAs(text, l, includingVat);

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
  return figuresAs(name, result, l, entries, beforeVat, "total_including_vat");
}

/**
 * The amounts including VAT of a result on a list that excludes VAT (live, V2 turns, `amounts_said: including_vat`);
 * null when there is nothing to add (a list that includes VAT or has no VAT, a refusal, prices withheld). Same shape
 * as beforeVatFigures.
 */
export function includingVatFigures(name: string, result: Record<string, unknown>, l: List, entries: readonly PriceListEntry[] = []): BeforeVatFigures | null {
  if (l.pricesIncludeTax || l.taxRateBp <= 0) return null;
  return figuresAs(name, result, l, entries, includingVat, "total_before_vat");
}

/** A result's list amounts converted (`to`); `lineKey`: the key of a line amount on this list. */
function figuresAs(name: string, result: Record<string, unknown>, l: List, entries: readonly PriceListEntry[], to: Convert, lineKey: string): BeforeVatFigures | null {
  const money = (minor: number, period?: "month" | "year") => formatMoney(to(minor, l), l.currency, period ? { period } : {});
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
    const lines = (result.lines as Record<string, unknown>[]).map((x) => (typeof x[lineKey] === "string" ? amountAs(x[lineKey] as string, l, to) : null));
    return lines.some((x) => x !== null) ? { lines } : null;
  }
  if (name === "check_offer" && result.offer && typeof result.offer === "object") {
    const terms = (result.offer as { terms?: unknown }).terms;
    if (typeof terms !== "string" || !moneyIn(terms, l.currency).length) return null;
    const b = textAs(terms, l, to);
    return b === null ? null : { terms: b };
  }
  return null;
}

/**
 * Which of search_catalog's volume prices to show (VOLUME_SHOWN_KEY), by `keep` (lib/agent/v2/price-ask.ts
 * volumeTierFilter, given each tier and its item's SKU): per SKU, the indexes kept, in the order the tool lists them (one-time tiers, then recurring
 * tiers, each in the entry's order). Null when every volume price stays.
 */
export function volumeShownOf(result: Record<string, unknown>, entries: readonly PriceListEntry[], keep: (t: { minQty: number }, sku: string) => boolean): Record<string, number[]> | null {
  if (!Array.isArray(result.items)) return null;
  const bySku = new Map(entries.map((e) => [e.sku, e]));
  const shown: Record<string, number[]> = {};
  for (const i of result.items as Record<string, unknown>[]) {
    const e = typeof i.sku === "string" ? bySku.get(i.sku) : undefined;
    if (!e || !Array.isArray(i.volume_prices) || !i.volume_prices.length) continue;
    const tiers = [...(e.oneTimeCharged ? e.oneTimeTiers : []), ...(e.recurringCharged ? e.recurringTiers : [])];
    if (tiers.length !== i.volume_prices.length) continue;
    const kept = tiers.flatMap((t, n) => (keep(t, i.sku as string) ? [n] : []));
    if (kept.length < tiers.length) shown[i.sku as string] = kept;
  }
  return Object.keys(shown).length ? shown : null;
}
