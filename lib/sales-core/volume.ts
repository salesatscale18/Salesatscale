/**
 * Whether a volume price is relevant to the buyer now (the sales setting `volume_prices: when_relevant`; owner, Dec
 * 2026). Used by chat (lib/agent/v2 volumeTierFilter) and by voice's unit prices since plan step 5
 * (lib/voice-guarded/unit-prices.ts volumeTierShown), per item and tier. Also what the buyer said about quantity and
 * volume (volumeAskOf: VOLUME_WORDS, BETTER_PRICE_WORDS), read by both channels.
 *
 * Pure: no database, no I/O, no channel code.
 */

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
