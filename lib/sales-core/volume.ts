/**
 * Whether a volume price is relevant to the buyer now (the sales setting `volume_prices: when_relevant`; owner, Dec
 * 2026). Used by chat (lib/agent/v2 volumeTierFilter) and by voice's unit prices since plan step 5
 * (lib/voice-guarded/unit-prices.ts volumeTierShown), per item and tier. Also what the buyer said about quantity and
 * volume (volumeAskOf: VOLUME_WORDS, BETTER_PRICE_WORDS), read by both channels.
 *
 * Also the next cheaper volume tier after a quote (nextTierFor, nextTiersFor) and whether to surface it
 * (nextTierRelevant): a buyer quoted 9 units with a tier from 10 can be told what 10 would cost.
 *
 * Pure: no database, no I/O, no channel code.
 */
import type { SalesSettingValue } from "./settings";

/** A known quantity at least this share of a tier's minimum is "close" to it (within about 20% below it, or above). */
export const VOLUME_NEAR_SHARE = 0.8;

/**
 * True when the buyer asked for a better price or a discount, or when a known quantity is at least 80% of the tier's
 * minimum quantity (within about 20% below it, or above it). An unknown quantity with no such ask: false.
 */
export function volumeRelevant(o: { qty?: number | null; tierMinQty: number; askedForBetterPrice?: boolean }): boolean {
  if (o.askedForBetterPrice) return true;
  if (o.qty === null || o.qty === undefined || !Number.isFinite(o.qty) || o.qty <= 0) return false;
  if (!Number.isFinite(o.tierMinQty) || o.tierMinQty <= 0) return false;
  return o.qty >= o.tierMinQty * VOLUME_NEAR_SHARE;
}

/**
 * What the buyer said about quantity: the largest quantity named (not an amount of money), a volume-price question,
 * and (`betterPrice`, set only when true) an ask for a better price or a discount (volumeRelevant).
 */
export type VolumeAsk = { quantity: number | null; asked: boolean; betterPrice?: boolean };

/** A question about volume, bulk or quantity prices (English and Hebrew). */
export const VOLUME_WORDS = /\b(volume|bulk|wholesale|quantity discount|discount for (?:more|quantity)|price (?:per|for) (?:more|larger)|tier(?:s|ed)?)\b|כמות|סיטונא|בכמויות/i;
/** An ask for a better price or a discount (English and Hebrew): the owner's "when relevant" rule (Dec 2026). */
export const BETTER_PRICE_WORDS = /\b(better (?:price|deal|offer)|best price|lower price|discount(?:s|ed)?|cheaper|price break|do (?:any )?better)\b|הנחה|הנחות|מחיר טוב יותר|מחיר יותר טוב|מחיר נמוך יותר|זול יותר|יותר זול/i;
/** A number that is money or a share, not a quantity (₪500, 500 ₪, $5, 500 NIS, 10%). */
const MONEY_BEFORE = /[₪$€£]\s?$/;
const MONEY_AFTER = /^\s*(?:₪|\$|€|£|%|nis\b|ils\b|shekel|ש"ח|ש״ח|שח|שקל)/i;
/** A number that is part of a date, a time or a phone number (15/12, 10:30, 050-1234567). */
const PART_BEFORE = /[/:.\-]$/;
const PART_AFTER = /^(?:[/:\-]|\.\d)/;

/** The buyer's quantity and volume question in their recent lines (pure; the largest whole number that is not money). */
export function volumeAskOf(lines: readonly string[]): VolumeAsk {
  let quantity: number | null = null;
  let asked = false;
  let betterPrice = false;
  for (const body of lines) {
    if (VOLUME_WORDS.test(body)) asked = true;
    if (BETTER_PRICE_WORDS.test(body)) betterPrice = true;
    for (const m of body.matchAll(/\d[\d,]*(?:\.\d+)?/g)) {
      const at = m.index ?? 0;
      const before = body.slice(Math.max(0, at - 2), at);
      const after = body.slice(at + m[0].length);
      if (MONEY_BEFORE.test(before) || MONEY_AFTER.test(after) || PART_BEFORE.test(before) || PART_AFTER.test(after) || m[0].startsWith("0")) continue;
      const n = Number(m[0].replace(/,/g, ""));
      // A year (2027) is not a quantity either.
      if (!Number.isInteger(n) || n <= 0 || n >= 100_000 || (n >= 1900 && n <= 2100)) continue;
      if (quantity === null || n > quantity) quantity = n;
    }
  }
  return { quantity, asked, ...(betterPrice ? { betterPrice } : {}) };
}

/** One quoted line, as the quote priced it: the item, its quantity and its unit price (minor units, before VAT as stored). */
export type NextTierLine = { sku: string; qty: number; unitMinor: number };
/** One volume tier of an item: from `minQty` units each costs `unitMinor` (the price list's `{ minQty, priceMinor }`). */
export type NextTierPrice = { minQty: number; unitMinor: number };
/**
 * The next cheaper tier above a quoted line's quantity. `unitsToReach` = fromQty − qty; `savingPerUnitMinor` = the
 * line's unit price − the tier's; `totalAtTierMinor` = fromQty × the tier's unit price; `totalNowMinor` = qty × the
 * line's unit price. Reaching the tier can raise the total (10 × 550 = 5,500 against 9 × 590 = 5,310): both totals are
 * given, and nothing here claims a saving on the total. Minor units, before VAT as stored; no wording.
 */
export type NextTier = {
  sku: string; fromQty: number; unitMinor: number; unitsToReach: number; savingPerUnitMinor: number; totalAtTierMinor: number; totalNowMinor: number;
};

const wholePositive = (n: number) => Number.isInteger(n) && n > 0;
const isAmount = (n: number) => Number.isFinite(n) && n >= 0;

/**
 * The NEXT volume tier above a quoted line's quantity that is cheaper than its unit price (pure; tiers in any order).
 * Not the best tier: among the cheaper tiers above `qty`, the one with the smallest minimum quantity. Null when there is
 * none (no higher tier, the quantity already qualifies for the best tier, or no higher tier is cheaper) or the line is
 * invalid (quantity not a whole number above 0, unit price not an amount). Invalid tiers are skipped.
 */
export function nextTierFor(line: NextTierLine, tiers: readonly NextTierPrice[]): NextTier | null {
  if (!line || typeof line.sku !== "string" || !wholePositive(line.qty) || !isAmount(line.unitMinor)) return null;
  let next: NextTierPrice | null = null;
  for (const t of tiers ?? []) {
    if (!t || !wholePositive(t.minQty) || !isAmount(t.unitMinor)) continue;
    if (t.minQty <= line.qty || t.unitMinor >= line.unitMinor) continue;
    if (!next || t.minQty < next.minQty || (t.minQty === next.minQty && t.unitMinor < next.unitMinor)) next = t;
  }
  if (!next) return null;
  return {
    sku: line.sku,
    fromQty: next.minQty,
    unitMinor: next.unitMinor,
    unitsToReach: next.minQty - line.qty,
    savingPerUnitMinor: line.unitMinor - next.unitMinor,
    totalAtTierMinor: next.minQty * next.unitMinor,
    totalNowMinor: line.qty * line.unitMinor,
  };
}

/** Each item's volume tiers by SKU, a Map or a plain object. An item with no tiers: absent or an empty list. */
export type TiersBySku = ReadonlyMap<string, readonly NextTierPrice[]> | Readonly<Record<string, readonly NextTierPrice[]>>;

function tiersOf(bySku: TiersBySku, sku: string): readonly NextTierPrice[] {
  if (bySku instanceof Map) return bySku.get(sku) ?? [];
  const rec = bySku as Readonly<Record<string, readonly NextTierPrice[]>>;
  return Object.prototype.hasOwnProperty.call(rec, sku) ? (rec[sku] ?? []) : [];
}

/** nextTierFor for every line of a quote: the lines that have a next cheaper tier, in line order (pure). */
export function nextTiersFor(lines: readonly NextTierLine[], tiersBySku: TiersBySku): NextTier[] {
  const out: NextTier[] = [];
  for (const line of lines ?? []) {
    const next = line ? nextTierFor(line, tiersOf(tiersBySku, line.sku)) : null;
    if (next) out.push(next);
  }
  return out;
}

/**
 * Whether to surface a next tier after a quote (pure), by the owner's rule and the `volume_prices` setting:
 * - an explicit ask for a better price or for more units: true under every setting (`never` too);
 * - `always`: true;
 * - `when_relevant`, no ask: volumeRelevant for the quoted quantity (fromQty − unitsToReach) and the tier's minimum,
 *   i.e. the quantity is within the near share of the tier (VOLUME_NEAR_SHARE);
 * - `never`, no ask: false.
 * No next tier (null): false.
 */
export function nextTierRelevant(
  next: Pick<NextTier, "fromQty" | "unitsToReach"> | null,
  o: { askedForBetterPrice: boolean; volumePrices: SalesSettingValue<"volume_prices"> },
): boolean {
  if (!next) return false;
  if (o.askedForBetterPrice || o.volumePrices === "always") return true;
  if (o.volumePrices === "never") return false;
  return volumeRelevant({ qty: next.fromQty - next.unitsToReach, tierMinQty: next.fromQty, askedForBetterPrice: false });
}
