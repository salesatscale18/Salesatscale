/**
 * "Quantity on a quote" (owner decision, 15 Dec 2026; design 2B): where a quote line's quantity for an item comes from.
 * The platform rule: every quantity on a quote has a source: the buyer said it, the catalog fixes it, or the agent
 * states it as an assumption. Per catalog item the company picks what the catalog fixes:
 * - `buyer`: the buyer says how many (the default for products);
 * - `one_per_order`: one per quote (the default for services and subscriptions; more only when the buyer says so);
 * - `one_per_site`: one per site (the default for an item the catalog's own rules tie to sites).
 * Pure. Nothing here is keyed on a company's words: the defaults come from the item's kind, its charge and the
 * catalog's own rules (no SKU, unit or product word is named in code).
 */
import type { QuoteQtySource } from "@/db/schema";
import type { FitRule } from "./fit";
import type { AutoAddRule } from "@/lib/pricing/auto-add";
import { siteTiedSkus } from "@/lib/voice/quote-quantities";

export const QUOTE_QTY_SOURCES: readonly QuoteQtySource[] = ["buyer", "one_per_order", "one_per_site"];

export const isQuoteQtySource = (v: unknown): v is QuoteQtySource => typeof v === "string" && (QUOTE_QTY_SOURCES as readonly string[]).includes(v);

/** What the resolver reads of an item: its stored choice, its kind, and whether it has a recurring charge (a subscription). */
export type QuoteQtyItem = { sku: string; quoteQty?: QuoteQtySource | null; kind?: "product" | "service" | null; recurring?: boolean };

/** Why an item has its source: stored on the item, from the catalog's rules (site-tied, or added once), or the default for its kind. */
export type QuoteQtyFrom = "stored" | "rule" | "kind";

/**
 * The item's "Quantity on a quote" when nothing is stored: `one_per_site` when the catalog itself ties it to sites (the
 * "one per site" item of a `requires … perSite` fit rule, or an "Add automatically with" item added "× number of
 * sites"), `one_per_order` for an item added once per quote, a service or a subscription (a recurring charge), else
 * `buyer`.
 */
export function defaultQuoteQty(item: Omit<QuoteQtyItem, "quoteQty">, rules: readonly (FitRule | AutoAddRule)[] = [], autoAdd: readonly AutoAddRule[] = []): { source: QuoteQtySource; from: QuoteQtyFrom } {
  const tied = siteTiedSkus(rules, autoAdd);
  if (tied.perSite.has(item.sku)) return { source: "one_per_site", from: "rule" };
  if (tied.once.has(item.sku)) return { source: "one_per_order", from: "rule" };
  if (item.kind === "service" || item.recurring) return { source: "one_per_order", from: "kind" };
  return { source: "buyer", from: "kind" };
}

/** The item's "Quantity on a quote": the stored value when set, else its default (defaultQuoteQty). */
export function quoteQtySourceOf(item: QuoteQtyItem, rules: readonly (FitRule | AutoAddRule)[] = [], autoAdd: readonly AutoAddRule[] = []): QuoteQtySource {
  return quoteQtyOf(item, rules, autoAdd).source;
}

/** quoteQtySourceOf with where the value comes from (the product form shows it). */
export function quoteQtyOf(item: QuoteQtyItem, rules: readonly (FitRule | AutoAddRule)[] = [], autoAdd: readonly AutoAddRule[] = []): { source: QuoteQtySource; from: QuoteQtyFrom } {
  if (isQuoteQtySource(item.quoteQty)) return { source: item.quoteQty, from: "stored" };
  return defaultQuoteQty(item, rules, autoAdd);
}
