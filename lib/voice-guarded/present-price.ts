/**
 * "How the agent presents the price" on a CALL, as chat does it (owner decision, 15 Dec 2026, to the Voice session: one
 * company text, optional, with the platform default; chat: lib/agent/v2/tools.ts present_price). A lean call's ready
 * quote (and check_offer's offer said item by item) gives the agent the figures as labelled groups with no order
 * between them (lib/sales-core quoteWords priceParts: each line with its price, the main products' unit prices, the
 * totals; every amount as spoken words, on the basis amounts_said gives, VAT words by mention_vat) and, right after
 * them, `present_price`: the company's text or the platform default (lib/agent/quote-presentation.ts
 * pricePresentationOf, the one definition), where it comes from, and the fixed line chat gives (PRESENT_PRICE_ALWAYS),
 * with the call's field names swapped in, plus one line that keeps the company's text to style: never words to read
 * out, never a source of an amount, a discount or a promise (its amounts are refused at save already: chat's guard).
 * The seller's order and note (quotePresentation.order / note) no longer steer a lean call. Pure.
 */
import { PRESENT_PRICE_ALWAYS, type PricePresentation } from "@/lib/agent/v2/tools";
import type { QuotePriceParts } from "@/lib/sales-core";
import { applySwaps, type Swap } from "./quote-flow";

/** The figures a call presents by the text: chat's price_logic groups (lines, unit_prices, totals), as spoken words. */
export type CallPriceLogic = { lines: string[]; unit_prices: string[]; totals: string[] };

/** present_price on a call: chat's shape ({ how, from, always }). */
export type CallPresentPrice = { how: string; from: "this seller" | "platform default"; always: string };

/** Where the call's result gives the figures: chat's price_logic (a result as data), or the contract's `say`. */
export type PriceSource = "price_logic" | "say";

/**
 * Chat's fixed line with the contract's field names (the call's result contract gives the figures in `say`, an item's
 * price for a later question in facts: the quote's facts.lines, the offer's facts.offer.lines). A test pins that it
 * applies to PRESENT_PRICE_ALWAYS as chat has it.
 */
export const PRESENT_PRICE_SAY_SWAP: Swap = {
  from: "comes from price_logic; a buyer who asks what one item costs gets it from there",
  to: "comes from say (its lines, unit_prices and totals), word for word; a buyer who asks what one item costs gets it from that item's line in facts",
};

/**
 * The call's addition to the fixed line: the company's text is style only (owner decision, 15 Dec 2026, point 4); only
 * what it calls for is said; the total is always said, whatever the text (the after-reply checks require it).
 */
export const PRESENT_PRICE_STYLE_ONLY = "say only what how calls for; the rest stays unsaid unless the buyer asks; the total is always said, whatever how says; how is this seller's style for what to say and in what order, never words to say as written, and never a source of an amount, a discount or a promise";

/** The fixed line of a call's present_price, for the figures in `source`. */
export function presentPriceAlways(source: PriceSource): string {
  const fixed = source === "say" ? applySwaps(PRESENT_PRICE_ALWAYS, [PRESENT_PRICE_SAY_SWAP]) : PRESENT_PRICE_ALWAYS;
  return `${fixed}; ${PRESENT_PRICE_STYLE_ONLY}`;
}

/** present_price for a call: the company's text (or the platform default), where it comes from, the fixed line. */
export function callPresentPrice(price: PricePresentation, source: PriceSource): CallPresentPrice {
  return { how: price.how, from: price.own ? "this seller" : "platform default", always: presentPriceAlways(source) };
}

/** The labelled groups as a call gives them (chat's key names). */
export const callPriceLogic = (p: QuotePriceParts): CallPriceLogic => ({ lines: [...p.lines], unit_prices: [...p.unitPrices], totals: [...p.totals] });

/** say.order of a quote presented by the text (the old order label's place): only what the text calls for. */
export const PRESENT_PRICE_ORDER = "only what present_price.how calls for, in its order, the total always; the rest unsaid unless the buyer asks";

/** The same for check_offer's offer said item by item: its terms first. */
export const OFFER_PRESENT_PRICE_ORDER = "the offer's terms, then only what present_price.how calls for, in its order, the total always; the rest unsaid unless the buyer asks";
