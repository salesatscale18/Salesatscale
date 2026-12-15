/**
 * The chat's quote-quantities guard (design 2B, owner-approved 15 Dec 2026): every quantity on a quote has a source.
 * A line passes when:
 * - the buyer said the number (or a product or sum of the buyer's numbers: the shared check of calls,
 *   lib/voice/quote-quantities.ts ungroundedQuoteLine, imported as it is, with `siteFallback: false`);
 * - the catalog fixes it: an item "One per order" at 1, an item "One per site" at the number of sites
 *   (lib/catalog/quote-qty.ts quoteQtySourceOf);
 * - a deal field that counts this item holds the number (lib/leads/deal-estimate.ts dealItemCounts: a company that made
 *   the quantity a question, a stated assumption on that question included);
 * - the agent proposed the number and the buyer's next message agreed (the shared check's `agreed`);
 * - after two counted asks, the agent quotes on it as a stated assumption (`assumed` key "quantity:<SKU>"), or quoted on
 *   that same assumption before.
 * Every line is checked and every failing one is reported (the full picture). The asks are counted by the app
 * (lib/agent/tools.ts, reserved deal-state keys `_qty_asked_<SKU>`), never by the model. Chat only: a call's tool
 * context never carries `chatQuantities`, so calls keep their own guard (lib/voice/quote-quantities.ts) unchanged.
 * Pure.
 */
import type { QuoteQtySource } from "@/db/schema";
import { ungroundedQuoteLine, type BuyerLine, type QuantityLine } from "@/lib/voice/quote-quantities";

/** The reserved deal-state key that counts the asks for an item's quantity (not `_asked_`: the step's question count does not move). */
export const QTY_ASKED_PREFIX = "_qty_asked_";
export const qtyAskedKey = (sku: string) => `${QTY_ASKED_PREFIX}${sku}`;
/** The reserved deal-state key that keeps a quantity quoted on a stated assumption (a later quote with the same number passes). */
export const QTY_ASSUMED_PREFIX = "_qty_assumed_";
export const qtyAssumedKey = (sku: string) => `${QTY_ASSUMED_PREFIX}${sku}`;
/** The `assumed` key of a quantity (create_quote): "quantity:<SKU>". */
export const QTY_ASSUMED_KEY = "quantity:";
export const qtyAssumedArg = (sku: string) => `${QTY_ASSUMED_KEY}${sku}`;

/** The rule name of the refusal (the same name calls use: lib/voice/quote-quantities.ts QUANTITY_NOT_GIVEN_RULE). */
export const QUANTITY_NOT_GIVEN = "Quantity not given";

/** One quote line's item as the guard reads it: its name as the agent says it, and its "Quantity on a quote". */
export type QtyItem = { name: string; source: QuoteQtySource };

/** A line whose quantity has no source: the item, its name, how often the app counted an ask, and whether it waits for the site count. */
export type UngroundedQty = { sku: string; qty: number; name: string; asked: number; needsSites: boolean };

export function ungroundedQuantities(o: {
  lines: readonly { sku: string; qty: number }[];
  items: ReadonlyMap<string, QtyItem>;
  /** Every buyer message of the conversation, each with the agent message right before it. */
  buyerLines: readonly BuyerLine[];
  /** The conversation's messages in order (agent and buyer), for a number the agent proposed and the buyer agreed to. */
  convLines: readonly QuantityLine[];
  /** The site count the deal fields give, when one does. */
  sites: number | null;
  /** The count of each item a deal field gives (dealItemCounts). */
  fieldCounts: ReadonlyMap<string, number>;
  /** Quantities quoted on a stated assumption before (`_qty_assumed_<SKU>`), and the ones this call declares (`assumed`). */
  assumed: ReadonlyMap<string, number>;
  /** The app's count of asks per item (`_qty_asked_<SKU>`). */
  asked: ReadonlyMap<string, number>;
}): UngroundedQty[] {
  const out: UngroundedQty[] = [];
  for (const l of o.lines) {
    if (!Number.isInteger(l.qty) || l.qty <= 0) continue;
    const item = o.items.get(l.sku);
    // An item the catalog does not have is refused by the quote itself.
    if (!item) continue;
    if (item.source === "one_per_order" && l.qty === 1) continue;
    if (o.fieldCounts.get(l.sku) === l.qty) continue;
    const asked = o.asked.get(l.sku) ?? 0;
    if (asked >= 2 && o.assumed.get(l.sku) === l.qty) continue;
    const perSite = item.source === "one_per_site";
    const open = ungroundedQuoteLine({
      lines: [l], buyerLines: o.buyerLines, callLines: o.convLines, sites: o.sites, refusedAt: null,
      perSiteSkus: new Set(perSite ? [l.sku] : []), onceSkus: new Set(), siteFallback: false,
    });
    if (!open) continue;
    out.push({ sku: l.sku, qty: l.qty, name: item.name, asked, needsSites: perSite && o.sites === null });
  }
  return out;
}

const names = (xs: readonly UngroundedQty[]) => [...new Set(xs.map((x) => x.name))].join(", ");

/**
 * The refusal's `next` (owner-approved wording Q1 to Q4, 15 Dec 2026). The action of the least-asked group, with every
 * failing item listed by how often it was asked (never "A and B" as one ask); an item one per site with no site count
 * (and asked fewer than two times) asks for the number of sites (Q4).
 */
export function quantityNext(open: readonly UngroundedQty[]): string {
  const sites = open.filter((x) => x.needsSites && x.asked < 2);
  const rest = open.filter((x) => !(x.needsSites && x.asked < 2));
  const first = rest.filter((x) => x.asked === 0);
  const once = rest.filter((x) => x.asked === 1);
  const twice = rest.filter((x) => x.asked >= 2);
  const groups = [
    first.length ? `: ${names(first)}` : "",
    once.length ? `asked once: ${names(once)}` : "",
    twice.length ? `asked twice: ${names(twice)}` : "",
  ].filter(Boolean);
  const which = groups.length ? `(the buyer has not said how many${groups.map((g, i) => (i === 0 ? (g.startsWith(":") ? g : `, ${g}`) : `; ${g}`)).join("")})` : "";
  const keys = [...new Set(twice.map((x) => x.sku))].map((s) => `{key: "${qtyAssumedArg(s)}", value}`).join(", ");
  const action = first.length
    ? `ask how many, in your own words, saying it is so you can give the exact price ${which}`
    : once.length
      ? `ask once more, in other words, or suggest a number and wait for their yes ${which}`
      : twice.length
        ? `make the quote on a stated assumption for the quantity (create_quote with assumed [${keys}]) and say the assumption in one short clause ${which}`
        : "";
  const siteAsk = sites.length ? `ask for the number of sites, in your own words (needed for: ${names(sites)}, one per site)` : "";
  return [action, siteAsk].filter(Boolean).join("; ");
}
